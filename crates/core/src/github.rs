//! GitHub API access: authentication, pull request metadata (REST), and
//! Viewed-sync GraphQL calls (M4, docs/design.md §16 "GitHub 連携").
//!
//! Unlike the rest of `serpiff_core`, this module is async (`reqwest`),
//! since the server owns a `tokio` runtime and would otherwise have to
//! `spawn_blocking` an HTTP client for no reason. Everything else in this
//! crate stays synchronous.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::config::TokenSource;
use crate::error::{Error, Result};
use crate::git::Sha;

pub(crate) mod rest_state;
pub use rest_state::{REST_PAUSE_BELOW, RestRateLimit, rest_paused_until, rest_rate_limit};

/// The default GitHub API base URL (the key of [`rest_rate_limit`] for the
/// real GitHub).
pub const DEFAULT_API_BASE: &str = "https://api.github.com";

/// The default GitHub GraphQL API endpoint — everything M4 adds (Viewed
/// sync) goes through this. See docs/design.md §16 "GitHub 連携".
pub const DEFAULT_GRAPHQL_URL: &str = "https://api.github.com/graphql";

/// Cap on the number of aliased `markFileAsViewed`/`unmarkFileAsViewed`
/// mutations [`set_files_viewed`] packs into a single GraphQL request
/// (chunking a larger mark/unmark set across several requests). Chosen
/// generously under GitHub's own per-request cost limits while keeping a
/// single request's query text a reasonable size; not derived from a
/// documented GitHub limit, just a round number that comfortably covers the
/// common case (most pushes touch far fewer files than this).
pub const MAX_MUTATIONS_PER_REQUEST: usize = 50;

/// Longest `Error::Github` response body to keep verbatim; longer bodies
/// (GitHub error pages are sometimes HTML) are truncated so one bad
/// response can't bloat logs or error displays.
pub(crate) const MAX_GITHUB_ERROR_MESSAGE_LEN: usize = 500;

/// Per-request timeout for the shared client, covering connect + the whole
/// response (`reqwest`'s `timeout` is end-to-end, not just connect). Without
/// one, a GitHub API call that hangs (a network partition, a stalled TLS
/// handshake) would block a poller tick — or an HTTP route handler —
/// indefinitely.
const GITHUB_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Strips the request URL from a [`reqwest::Error`] before it's ever
/// wrapped in [`Error::Http`] (review n2, Git LFS): a presigned LFS
/// download URL (`LfsDownloadAction::href`) carries its actual
/// authorization in its query string (an S3 signature) — echoing a
/// transport error's `Display`/`Debug` (which `reqwest` includes the
/// request URL in) into a log line, or into this crate's own `Error::Http`
/// → `ApiError` JSON body, would leak a working, time-limited credential.
/// `reqwest::Error::without_url` is `reqwest`'s own documented way to drop
/// it. Applied uniformly to every `.send()`/`.chunk()` on the Git LFS
/// paths below (the batch call's own URL is never secret, but there is no
/// reason to treat the two calls differently and every reason not to trust
/// remembering which one matters).
pub(crate) fn strip_url(e: reqwest::Error) -> Error {
    Error::Http(e.without_url())
}

/// The shared HTTP client for all GitHub API calls, built once (`reqwest`
/// recommends reusing a client so connections/TLS sessions get pooled)
/// rather than per-request. Falls back to `Client::new()` (no timeout) if
/// building with one somehow fails, rather than panicking — serpiff would
/// still rather make GitHub API calls without a timeout than not at all.
pub(crate) fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(GITHUB_REQUEST_TIMEOUT)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

/// Obtains a GitHub API token per `source`.
///
/// serpiff never stores a token itself: for [`TokenSource::Gh`] it runs
/// `gh auth token` fresh every time (failing with [`Error::GithubAuth`],
/// including a hint to run `gh auth login`, on a non-zero exit, or to
/// install the CLI if it's missing entirely); for [`TokenSource::Env`] it
/// reads `GITHUB_TOKEN`.
pub async fn token(source: TokenSource) -> Result<String> {
    match source {
        TokenSource::Env => std::env::var("GITHUB_TOKEN")
            .map_err(|_| Error::GithubAuth("GITHUB_TOKEN is not set".to_string())),
        TokenSource::Gh => {
            let output = serpiff_lsp::process::tokio_command("gh")
                .args(["auth", "token"])
                // `gh auth token` reads nothing from stdin; inheriting the
                // caller's own could let it block waiting for input.
                .stdin(std::process::Stdio::null())
                // So a caller wrapping this in a timeout (e.g. the `/api/setup`
                // probe) actually kills the child on timeout instead of it
                // lingering after the future that spawned it is dropped.
                .kill_on_drop(true)
                .output()
                .await
                .map_err(map_gh_spawn_error)?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                return Err(Error::GithubAuth(format!(
                    "`gh auth token` failed ({stderr}); run `gh auth login`"
                )));
            }
            Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
        }
    }
}

/// Maps a failure to even spawn `gh` into an actionable [`Error::GithubAuth`]
/// when the binary itself is missing from `PATH`, or passes any other I/O
/// error through as [`Error::Io`].
fn map_gh_spawn_error(e: std::io::Error) -> Error {
    if e.kind() == std::io::ErrorKind::NotFound {
        Error::GithubAuth(
            "`gh` not found on PATH; install GitHub CLI (https://cli.github.com) \
             or set github_token = \"env\" in config.toml"
                .to_string(),
        )
    } else {
        Error::Io(e)
    }
}

/// The pull request fields serpiff cares about.
///
/// `Serialize`d as-is for `GET /api/repos/{id}/pulls/{number}` (see
/// `serpiff_server::routes::repos::pull_request_preview`) — the wire shape
/// is exactly these six fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PullRequest {
    /// The PR number.
    pub number: u64,
    /// The PR title.
    pub title: String,
    /// The current head commit.
    pub head_sha: Sha,
    /// The base branch name (e.g. `main`), as reported by GitHub — not
    /// prefixed with a remote name, unlike serpiff's own `base_ref`.
    pub base_ref: String,
    /// The head branch name.
    pub head_ref: String,
    /// How the footer names the head (Issue #743, docs/design.md §38): the
    /// branch name for a PR from the same repository, GitHub's own
    /// `head.label` (`owner:branch`) for a fork's PR (`cross_repository`), whose
    /// bare branch name (`main`) could be taken for the base's. Not part of the
    /// wire shape above.
    #[serde(skip)]
    pub head_label: String,
    /// True when the head lives in a different repository than the base
    /// (a fork's PR) — docs/design.md §1 「既存 worktree の提案」: a fork's
    /// `head_ref` says nothing about local branch names. A head repository
    /// GitHub reports as `null` (the fork was deleted) counts as true.
    pub cross_repository: bool,
    /// Whether the PR is open (`state == "open"`; closed and merged ones
    /// are not). Not part of the wire shape above.
    #[serde(skip)]
    pub open: bool,
    /// Whether the PR was merged (REST `merged`; a merged PR has `state:
    /// closed`, so `open` alone cannot tell it from a closed one). Not part
    /// of the wire shape above.
    #[serde(skip)]
    pub merged: bool,
    /// Whether the PR is a draft (REST `draft`). Not part of the wire shape
    /// above.
    #[serde(skip)]
    pub draft: bool,
}

impl PullRequest {
    /// This PR's base branch, in serpiff's own `base_ref` convention:
    /// `origin/<base_ref>` (e.g. `origin/main`).
    ///
    /// The one place this string is built, so every caller that needs to
    /// compare a session's stored `base_ref` against "what GitHub currently
    /// says the PR's base is" (session creation, the poller, and the manual
    /// refresh route) agrees on the exact same format.
    pub fn origin_base_ref(&self) -> String {
        format!("origin/{}", self.base_ref)
    }

    /// This PR's state as stored in `sessions.pr_state` (docs/design.md §16
    /// "状態の保存").
    ///
    /// Right for a PR read by number and for one read from the REST list
    /// (`pulls?head=...`) too: the list has no `merged` field, but
    /// `merged_at` is read into `merged` (docs/github-api.md §11).
    pub fn pr_state(&self) -> PrState {
        PrState::from_rest(if self.open { "open" } else { "closed" }, self.merged)
    }
}

/// The subset of GitHub's pull request API response we parse.
#[derive(Debug, Deserialize)]
struct PullRequestResponse {
    number: u64,
    title: String,
    head: RefInfo,
    base: RefInfo,
    #[serde(default)]
    state: String,
    #[serde(default)]
    merged: bool,
    /// Set on a merged PR. The list endpoint has no `merged` key, so this is
    /// how a merged PR is told from a closed one there (docs/github-api.md
    /// §11).
    #[serde(default)]
    merged_at: Option<String>,
    /// Also present on the list endpoint's elements.
    #[serde(default)]
    draft: bool,
}

#[derive(Debug, Deserialize)]
struct RefInfo {
    sha: String,
    #[serde(rename = "ref")]
    ref_name: String,
    /// `owner:branch`, also for a fork whose repository is deleted.
    #[serde(default)]
    label: Option<String>,
    /// `null` once the fork behind a PR's head is deleted.
    #[serde(default)]
    repo: Option<RepoInfo>,
}

#[derive(Debug, Deserialize)]
struct RepoInfo {
    full_name: String,
}

impl TryFrom<PullRequestResponse> for PullRequest {
    type Error = Error;

    fn try_from(r: PullRequestResponse) -> Result<Self> {
        // Unknown on either side (a deleted fork's `repo: null`) is treated
        // as a fork: the consumer then matches by head sha only, which can
        // never suggest a wrong local branch. GitHub names are
        // case-insensitive, hence `eq_ignore_ascii_case`.
        let cross_repository = match (&r.head.repo, &r.base.repo) {
            (Some(h), Some(b)) => !h.full_name.eq_ignore_ascii_case(&b.full_name),
            _ => true,
        };
        let head_label = match (cross_repository, r.head.label) {
            (true, Some(label)) if !label.is_empty() => label,
            _ => r.head.ref_name.clone(),
        };
        Ok(PullRequest {
            number: r.number,
            title: r.title,
            head_sha: r.head.sha.parse()?,
            base_ref: r.base.ref_name,
            head_ref: r.head.ref_name,
            head_label,
            cross_repository,
            open: r.state == "open",
            merged: r.merged || r.merged_at.is_some(),
            draft: r.draft,
        })
    }
}

/// Fetches pull request `number` of `owner/repo` from the real GitHub API.
pub async fn get_pull_request(
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<PullRequest> {
    get_pull_request_at(DEFAULT_API_BASE, token, owner, repo, number).await
}

/// Same as [`get_pull_request`], against `base_url` instead of the real
/// GitHub API — so the request can be pointed at a test server. `base_url`
/// has no trailing slash (e.g. `https://api.github.com`).
pub async fn get_pull_request_at(
    base_url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<PullRequest> {
    let url = format!("{base_url}/repos/{owner}/{repo}/pulls/{number}");
    let body = rest_get_ok(base_url, &url, token).await?;
    let body: PullRequestResponse = parse_rest_body(&body)?;
    body.try_into()
}

/// A conditional GET (docs/design.md §100) that must succeed: the raw body of
/// a 200 (or of a 304, from the remembered one), `Error::Github` otherwise.
async fn rest_get_ok(base_url: &str, url: &str, token: &str) -> Result<bytes::Bytes> {
    let (status, body) = rest_state::conditional_get(base_url, url, token).await?;
    if !(200..300).contains(&status) {
        return Err(Error::Github {
            status,
            message: rest_state::error_message(&body),
        });
    }
    Ok(body)
}

/// Parses a REST response body kept as raw bytes (the conditional-request
/// cache holds bytes, not a `reqwest::Response`).
fn parse_rest_body<T: serde::de::DeserializeOwned>(body: &[u8]) -> Result<T> {
    serde_json::from_slice(body).map_err(|e| malformed_rest(&e.to_string()))
}

/// The tip commit of branch `branch` of `owner/repo` on GitHub, from the REST
/// `GET /repos/{owner}/{repo}/git/ref/heads/{branch}` (docs/design.md §1
/// "base の tip の追従"). `Ok(None)` when the branch does not exist (404). The
/// PR's own `base.sha` and GraphQL's `baseRefOid` are not used: they are the
/// base as of the PR's last update, not its tip now.
pub async fn get_branch_tip(
    token: &str,
    owner: &str,
    repo: &str,
    branch: &str,
) -> Result<Option<Sha>> {
    get_branch_tip_at(DEFAULT_API_BASE, token, owner, repo, branch).await
}

/// Same as [`get_branch_tip`], against `base_url` (no trailing slash) instead
/// of the real GitHub API, so it can be pointed at a test server.
pub async fn get_branch_tip_at(
    base_url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    branch: &str,
) -> Result<Option<Sha>> {
    let url = branch_ref_url(base_url, owner, repo, branch);
    let (status, raw) = rest_state::conditional_get(base_url, &url, token).await?;
    if status == 404 {
        return Ok(None);
    }
    if !(200..300).contains(&status) {
        return Err(Error::Github {
            status,
            message: rest_state::error_message(&raw),
        });
    }
    #[derive(Deserialize)]
    struct RefResponse {
        object: RefObject,
    }
    #[derive(Deserialize)]
    struct RefObject {
        sha: String,
    }
    let body: RefResponse = parse_rest_body(&raw)?;
    Ok(Some(body.object.sha.parse()?))
}

/// The URL of the ref endpoint for a branch. A `/` in the branch name stays
/// as it is (`git/ref/heads/feature/x`, which GitHub accepts); anything else
/// that is not safe in a path is percent-encoded.
fn branch_ref_url(base_url: &str, owner: &str, repo: &str, branch: &str) -> String {
    format!(
        "{base_url}/repos/{owner}/{repo}/git/ref/heads/{}",
        percent_encode_query(branch)
    )
}

/// The user-facing text of a GitHub REST error body: the `message` of the
/// JSON `{"message": "...", "documentation_url": ...}`, or the body itself
/// when it is not that shape (plain text, a blob-store error).
pub(crate) fn github_error_message(body: &str) -> String {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("message")?.as_str().map(str::to_owned))
        .unwrap_or_else(|| body.to_owned())
}

/// What one `pulls?head=owner:branch&state=all` response says about a branch
/// (docs/design.md §1 "ブランチセッションの PR への昇格", §59 "ブランチの PR の
/// 印"). Both are picked from the same response, so the PR badge costs no
/// extra GitHub call.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BranchPulls {
    /// The open PR (draft included) with the highest number: the promotion
    /// candidate, and what `serp` (§32) picks.
    pub open: Option<PullRequest>,
    /// The closed and merged PRs (every one that is not open).
    pub closed: Vec<PullRequest>,
}

impl BranchPulls {
    /// The PR the branch badge shows (docs/design.md §59 "ブランチの PR の
    /// 印"): `open` when there is one, else the highest-numbered closed or
    /// merged PR whose head is one of `heads` (the session's `head_sha` and
    /// `remote_head`). A closed PR of an older branch of the same name (deleted
    /// after its merge, made again) must not show on the new work, and git is not
    /// asked, so the match is on the stored shas.
    ///
    /// `keep` is the number of the PR already stored as the badge while the
    /// worktree's head has not moved since (Issue #1423): a closed or merged PR
    /// of that number is chosen without matching its head (GitHub may have
    /// rewritten the head before the merge, so the shas no longer match).
    pub fn shown(&self, heads: &[&Sha], keep: Option<u64>) -> Option<PullRequest> {
        self.open.clone().or_else(|| {
            self.closed
                .iter()
                .filter(|pr| heads.contains(&&pr.head_sha) || keep == Some(pr.number))
                .max_by_key(|pr| pr.number)
                .cloned()
        })
    }
}

/// The state of a branch's PR as the Develop badge shows it (docs/design.md
/// §59 "ブランチの PR の印"), stored in `sessions.branch_pr_state` and sent to
/// the web (lowercase).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BranchPrState {
    Open,
    Draft,
    Closed,
    Merged,
}

impl BranchPrState {
    /// The text stored in `sessions.branch_pr_state`.
    pub fn as_str(self) -> &'static str {
        match self {
            BranchPrState::Open => "open",
            BranchPrState::Draft => "draft",
            BranchPrState::Closed => "closed",
            BranchPrState::Merged => "merged",
        }
    }

    /// Parses the text of `sessions.branch_pr_state`.
    pub fn parse(s: &str) -> Result<BranchPrState> {
        match s {
            "open" => Ok(BranchPrState::Open),
            "draft" => Ok(BranchPrState::Draft),
            "closed" => Ok(BranchPrState::Closed),
            "merged" => Ok(BranchPrState::Merged),
            other => Err(Error::InvalidStoreData(format!(
                "unknown branch_pr_state: {other:?}"
            ))),
        }
    }
}

impl PullRequest {
    /// The badge state: merged (`merged_at` set) wins, then closed, then an
    /// open one is a draft or not.
    pub fn branch_pr_state(&self) -> BranchPrState {
        if self.merged {
            BranchPrState::Merged
        } else if !self.open {
            BranchPrState::Closed
        } else if self.draft {
            BranchPrState::Draft
        } else {
            BranchPrState::Open
        }
    }
}

/// Finds the pull requests whose head is `owner:branch` of `owner/repo`
/// (docs/design.md §1, §59, docs/github-api.md §11): the open one (the
/// promotion candidate) and the one the branch badge shows. See
/// [`BranchPulls`]; with several the highest number wins
/// ([`highest_numbered`]).
pub async fn find_pull_requests_for_branch(
    token: &str,
    owner: &str,
    repo: &str,
    branch: &str,
) -> Result<BranchPulls> {
    find_pull_requests_for_branch_at(DEFAULT_API_BASE, token, owner, repo, branch).await
}

/// Same as [`find_pull_requests_for_branch`], against `base_url`.
///
/// The `owner:` prefix of `head=` is required: without it GitHub ignores the
/// filter and returns every pull request (docs/github-api.md §11).
pub async fn find_pull_requests_for_branch_at(
    base_url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    branch: &str,
) -> Result<BranchPulls> {
    let url = branch_pulls_url(base_url, owner, repo, branch);
    let raw = rest_get_ok(base_url, &url, token).await?;
    let body: Vec<PullRequestResponse> = parse_rest_body(&raw)?;
    let prs = body
        .into_iter()
        .map(PullRequest::try_from)
        .collect::<Result<Vec<_>>>()?;
    Ok(select_branch_pulls(prs))
}

/// Finds the open pull request whose head is `owner:branch` of `owner/repo`,
/// or `None` when there is none (what `serp` and the new-session form use,
/// docs/design.md §1, §32). With several (different bases) the highest number
/// wins ([`highest_numbered`]).
pub async fn find_open_pull_request_for_branch(
    token: &str,
    owner: &str,
    repo: &str,
    branch: &str,
) -> Result<Option<PullRequest>> {
    find_open_pull_request_for_branch_at(DEFAULT_API_BASE, token, owner, repo, branch).await
}

/// Same as [`find_open_pull_request_for_branch`], against `base_url`.
pub async fn find_open_pull_request_for_branch_at(
    base_url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    branch: &str,
) -> Result<Option<PullRequest>> {
    Ok(
        find_pull_requests_for_branch_at(base_url, token, owner, repo, branch)
            .await?
            .open,
    )
}

/// Picks [`BranchPulls`] out of the PRs of one `state=all` response.
fn select_branch_pulls(prs: Vec<PullRequest>) -> BranchPulls {
    let (open, closed): (Vec<_>, Vec<_>) = prs.into_iter().partition(|pr| pr.open);
    BranchPulls {
        open: highest_numbered(open),
        closed,
    }
}

/// The request URL of [`find_pull_requests_for_branch_at`]: `head` is
/// `owner:branch` (percent-encoded) and `state=all` returns closed and merged
/// PRs too (docs/design.md §59 "ブランチの PR の印"). `per_page=100` is the
/// maximum, so a branch with many re-opened PRs does not push the open one off
/// the default 30-item first page.
fn branch_pulls_url(base_url: &str, owner: &str, repo: &str, branch: &str) -> String {
    let head = percent_encode_query(&format!("{owner}:{branch}"));
    format!("{base_url}/repos/{owner}/{repo}/pulls?head={head}&state=all&per_page=100")
}

/// The pull request with the highest number, if any (the newest: an older
/// one is usually from before a re-open with another base).
fn highest_numbered(prs: Vec<PullRequest>) -> Option<PullRequest> {
    prs.into_iter().max_by_key(|pr| pr.number)
}

/// Percent-encodes `s` for use as a query-string value (everything except
/// RFC 3986 unreserved characters, `:` and `/`, which a query value may
/// carry as they are).
fn percent_encode_query(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b':' | b'/' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Truncates `s` to at most `max_len` bytes (at a UTF-8 char boundary,
/// never splitting a multi-byte character), appending `"..."` if it was
/// shortened.
pub(crate) fn truncate(mut s: String, max_len: usize) -> String {
    if s.len() <= max_len {
        return s;
    }
    let mut end = max_len;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s.truncate(end);
    s.push_str("...");
    s
}

/// The `Error::Github` message for a response body: trailing whitespace is
/// dropped, then it is bounded by [`MAX_GITHUB_ERROR_MESSAGE_LEN`]. The message
/// is usually embedded in a sentence (`github api error (N): {message}`), where
/// a trailing newline only breaks the line. Inner newlines are kept: they
/// separate the lines of a multi-line body.
pub(crate) fn bounded_error_message(mut message: String) -> String {
    message.truncate(message.trim_end().len());
    truncate(message, MAX_GITHUB_ERROR_MESSAGE_LEN)
}

// == GraphQL (M4: GitHub Viewed sync) ==================================
//
// docs/design.md §16 "GitHub 連携": everything below is GraphQL-only (the
// REST `get_pull_request` above stays as-is — Viewed only exists over
// GraphQL). One request shape (`POST` a `{"query", "variables"}` JSON body,
// `Authorization: Bearer <token>`, same `User-Agent` as the REST call),
// verified against the real API 2026-09-20.

/// One GraphQL response: HTTP 200 even when `errors` is non-empty — `data`
/// may then be partial or absent for just the failing field(s). Callers
/// decide what a given error means for their own request (see
/// [`pull_request_viewed_state`]/[`set_files_viewed`]); this type just
/// parses the shape.
#[derive(Debug, Clone, Deserialize)]
pub struct GraphqlResponse {
    /// The response's `data`, or `Value::Null` if absent entirely.
    #[serde(default)]
    pub data: serde_json::Value,
    /// The response's `errors`, or empty if absent/not present.
    #[serde(default)]
    pub errors: Vec<GraphqlError>,
}

/// One entry of a GraphQL response's `errors` array.
#[derive(Debug, Clone, Deserialize)]
pub struct GraphqlError {
    pub message: String,
    /// The path to the field that errored (e.g. `["m3"]` for a failing
    /// aliased mutation — see [`set_files_viewed`]). GraphQL allows a path
    /// element to be either a string (field/alias name) or an integer (a
    /// list index); this crate only ever reads a path whose one element is
    /// an alias name, but parses leniently (via `serde_json::Value`,
    /// stringified) rather than assuming that shape at the type level.
    #[serde(default, deserialize_with = "deserialize_error_path")]
    pub path: Vec<String>,
    /// GraphQL's `type` (`"FORBIDDEN"` for a missing token permission).
    #[serde(default, rename = "type", deserialize_with = "deserialize_error_kind")]
    pub kind: Option<String>,
}

/// Lenient like the path: a `type` that is not a string is `None`, not a
/// parse failure of the whole response.
fn deserialize_error_kind<'de, D>(deserializer: D) -> std::result::Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw: Option<serde_json::Value> = Deserialize::deserialize(deserializer)?;
    Ok(match raw {
        Some(serde_json::Value::String(s)) => Some(s),
        _ => None,
    })
}

fn deserialize_error_path<'de, D>(deserializer: D) -> std::result::Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw: Vec<serde_json::Value> = Deserialize::deserialize(deserializer)?;
    Ok(raw
        .into_iter()
        .map(|v| match v {
            serde_json::Value::String(s) => s,
            other => other.to_string(),
        })
        .collect())
}

/// Executes one GraphQL request against `url`. Non-2xx HTTP is still
/// [`Error::Github`] (its message bounded with [`truncate`]); a 2xx response with a populated `errors` array is returned as
/// `Ok` regardless — the caller inspects `GraphqlResponse::errors` itself,
/// since what a given error means (a hard failure vs. one failing alias out
/// of many) is call-site-specific.
pub(crate) async fn graphql_at(
    url: &str,
    token: &str,
    query: &str,
    variables: serde_json::Value,
) -> Result<GraphqlResponse> {
    let body = serde_json::json!({ "query": query, "variables": variables });
    let response = http_client()
        .post(url)
        .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
        .header(reqwest::header::USER_AGENT, "serpiff")
        .json(&body)
        .send()
        .await?;

    let status = response.status();
    if !status.is_success() {
        let message = response.text().await.unwrap_or_default();
        return Err(Error::Github {
            status: status.as_u16(),
            message: bounded_error_message(message),
        });
    }

    Ok(response.json().await?)
}

/// GitHub's per-file Viewed state on a PR's Files changed
/// (`viewerViewedState`), as reported to the token's own user.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ViewedState {
    Unviewed,
    Viewed,
    /// GitHub automatically demotes `Viewed` to `Dismissed` when the file's
    /// content changes under a push — treated the same as `Unviewed` by
    /// [`plan_viewed_sync`] (docs/design.md §16, "照合の規則").
    Dismissed,
}

/// One file's GitHub Viewed state, as returned by
/// [`pull_request_viewed_state`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileViewedState {
    /// The file's path, exactly as GitHub reports it — same convention as
    /// serpiff's own `FileEntry::path`/`file_states.path` (head-side, or
    /// base-side for a deleted file); no mapping is needed between the two
    /// (verified 2026-09-20, including for renamed/deleted files).
    pub path: String,
    pub state: ViewedState,
}

/// A pull request's GraphQL node id, current head, and every file's Viewed
/// state — as returned by [`pull_request_viewed_state`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestViewedState {
    /// The PR's GraphQL node id (`PR_kwDO…`), needed by
    /// [`set_files_viewed`]'s mutations.
    pub node_id: String,
    /// The PR's current head commit (GraphQL `headRefOid`) — compared
    /// against the session's own tracked head before writing anything (see
    /// docs/design.md §16 "照合（syncer）", step 3).
    pub head_sha: Sha,
    /// Every file on the PR's Files changed, with its Viewed state.
    pub files: Vec<FileViewedState>,
}

/// The read query §16/§1 of the design doc verified: PR node id, head, and
/// a page of `files` with `viewerViewedState`, paginated via
/// `$after`/`pageInfo`.
///
/// A plain multi-line literal, deliberately not `\`-continued: a `\` at
/// the end of a line swallows the newline AND the next line's indentation,
/// which once glued `headRefOid` and `files` into one unknown field.
/// GraphQL treats newlines as whitespace, so the literal newlines are fine.
const PULL_REQUEST_VIEWED_STATE_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){pullRequest(number:$number){
    id headRefOid
    files(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{path viewerViewedState}}
  }}
}";

#[derive(Debug, Deserialize)]
struct PullRequestViewedStatePage {
    id: String,
    #[serde(rename = "headRefOid")]
    head_ref_oid: String,
    files: FilesConnection,
}

#[derive(Debug, Deserialize)]
struct FilesConnection {
    #[serde(rename = "pageInfo")]
    page_info: PageInfo,
    nodes: Vec<FileNode>,
}

#[derive(Debug, Deserialize)]
struct PageInfo {
    #[serde(rename = "hasNextPage")]
    has_next_page: bool,
    #[serde(rename = "endCursor")]
    end_cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FileNode {
    path: String,
    #[serde(rename = "viewerViewedState")]
    viewer_viewed_state: ViewedState,
}

/// Turns one page's raw [`GraphqlResponse`] into the parsed
/// [`PullRequestViewedStatePage`], or the right [`Error::Github`] —
/// distinguishing two different "no data" shapes rather than treating both
/// as "not found":
///
/// - `data.repository.pullRequest` itself resolved to `null` (the query
///   executed fine, the PR just doesn't exist, or isn't visible to this
///   token): `404`, message from the first GraphQL error if there is one,
///   else a generic fallback.
/// - `data` is entirely absent/`null` (a rate limit, a whole-document
///   validation failure, "Something went wrong") — NOT the same as "not
///   found": `502`, message from the first GraphQL error. Silently falling
///   through to the `404` case here would misreport a transient failure as
///   "this PR doesn't exist".
///
/// Pure (no network), so both branches — and the successful parse — are
/// unit-testable directly against a hand-built [`GraphqlResponse`].
fn parse_pull_request_viewed_state_page(
    response: &GraphqlResponse,
) -> Result<PullRequestViewedStatePage> {
    if response.data.is_null() && !response.errors.is_empty() {
        return Err(Error::Github {
            status: 502,
            message: response.errors[0].message.clone(),
        });
    }

    let pr_value = response
        .data
        .get("repository")
        .and_then(|r| r.get("pullRequest"))
        .filter(|v| !v.is_null());
    let Some(pr_value) = pr_value else {
        let message = response
            .errors
            .first()
            .map(|e| e.message.clone())
            .unwrap_or_else(|| "pull request not found".to_string());
        return Err(Error::Github {
            status: 404,
            message,
        });
    };

    serde_json::from_value(pr_value.clone()).map_err(|e| Error::Github {
        status: 502,
        message: format!("malformed GraphQL response: {e}"),
    })
}

/// Fetches PR `number` of `owner/repo`'s node id, head commit, and every
/// file's Viewed state, paginating `files` until exhausted.
///
/// Fails with `Error::Github { status: 404, .. }` if the PR doesn't exist
/// (`repository.pullRequest` came back null — the message is the first
/// GraphQL error, or a generic fallback if GitHub didn't send one), or
/// `Error::Github { status: 502, .. }` for a GraphQL-level failure that
/// isn't specifically "not found" (see
/// [`parse_pull_request_viewed_state_page`]). A top-level transport/HTTP
/// failure propagates as-is from [`graphql_at`].
pub async fn pull_request_viewed_state(
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<PullRequestViewedState> {
    pull_request_viewed_state_at(DEFAULT_GRAPHQL_URL, token, owner, repo, number).await
}

/// Same as [`pull_request_viewed_state`], against `url` instead of the real
/// GitHub GraphQL endpoint — so it can be pointed at a test server.
pub async fn pull_request_viewed_state_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<PullRequestViewedState> {
    let mut node_id: Option<String> = None;
    let mut head_sha: Option<Sha> = None;
    let mut files = Vec::new();
    let mut after: Option<String> = None;

    loop {
        let variables = serde_json::json!({
            "owner": owner,
            "name": repo,
            "number": number,
            "after": after,
        });
        let response = graphql_at(url, token, PULL_REQUEST_VIEWED_STATE_QUERY, variables).await?;
        let page = parse_pull_request_viewed_state_page(&response)?;

        node_id.get_or_insert(page.id);
        head_sha.get_or_insert(page.head_ref_oid.parse()?);
        files.extend(page.files.nodes.into_iter().map(|n| FileViewedState {
            path: n.path,
            state: n.viewer_viewed_state,
        }));

        // `hasNextPage: true` with no `endCursor` is malformed (GitHub
        // always pairs the two), and looping with `after: None` would just
        // refetch the same first page forever — stop rather than hang.
        match (
            page.files.page_info.has_next_page,
            page.files.page_info.end_cursor,
        ) {
            (true, Some(cursor)) => after = Some(cursor),
            (true, None) | (false, _) => break,
        }
    }

    Ok(PullRequestViewedState {
        node_id: node_id.expect("set on the first (and every) page"),
        head_sha: head_sha.expect("set on the first (and every) page"),
        files,
    })
}

/// One `markFileAsViewed`/`unmarkFileAsViewed` mutation that failed within
/// a [`set_files_viewed`] request — the other aliases in the same request
/// still succeed (GitHub does not roll an aliased mutation batch back on
/// one failure).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewedSyncFailure {
    pub path: String,
    pub message: String,
}

/// One aliased GraphQL mutation request's query text, variables, and an
/// `alias -> path` map (so a per-alias error in the response can be mapped
/// back to the path it was for) — built by [`build_viewed_sync_mutations`].
struct ViewedSyncMutationRequest {
    query: String,
    variables: serde_json::Value,
    alias_paths: HashMap<String, String>,
}

/// Builds one aliased `markFileAsViewed`/`unmarkFileAsViewed` GraphQL
/// mutation request for `items` (`true` = mark, `false` = unmark; at most
/// [`MAX_MUTATIONS_PER_REQUEST`] combined — [`set_files_viewed_at`] chunks a
/// larger set before calling this). Every path is passed as its own
/// variable (`$p0`, `$p1`, ...), never interpolated into the query text —
/// see docs/design.md §16 "照合（syncer）"'s note on this (GraphQL
/// injection, and paths with characters that would need escaping
/// otherwise).
fn build_viewed_sync_mutations(
    pr_node_id: &str,
    items: &[(bool, &str)],
) -> ViewedSyncMutationRequest {
    let mut fields = String::new();
    let mut var_decls = String::from("$pr:ID!");
    let mut variables = serde_json::Map::new();
    variables.insert("pr".to_string(), serde_json::json!(pr_node_id));
    let mut alias_paths = HashMap::new();

    for (i, (is_mark, path)) in items.iter().enumerate() {
        let alias = if *is_mark {
            format!("m{i}")
        } else {
            format!("u{i}")
        };
        let mutation = if *is_mark {
            "markFileAsViewed"
        } else {
            "unmarkFileAsViewed"
        };
        let var = format!("p{i}");
        fields.push_str(&format!(
            " {alias}:{mutation}(input:{{pullRequestId:$pr,path:${var}}}){{clientMutationId}}"
        ));
        var_decls.push_str(&format!(",${var}:String!"));
        variables.insert(var, serde_json::json!(path));
        alias_paths.insert(alias, (*path).to_string());
    }

    ViewedSyncMutationRequest {
        query: format!("mutation({var_decls}){{{fields} }}"),
        variables: serde_json::Value::Object(variables),
        alias_paths,
    }
}

/// Turns one `set_files_viewed` request's raw [`GraphqlResponse`] into its
/// per-path failures, or the right hard [`Error::Github`] when the response
/// can't be attributed to individual paths at all:
///
/// - `data` is entirely absent/`null` alongside a non-empty `errors` (a
///   rate limit, a whole-document validation failure, "Something went
///   wrong") — none of the aliases in this request are known to have
///   succeeded or failed individually, so this is `Err`, not `Ok(vec![])`.
/// - An error whose `path` doesn't map to any alias THIS request actually
///   sent (same shape as the above, but scoped to one error rather than
///   the whole response) — also `Err`, for the same reason: there is no
///   path to attribute it to, so dropping it would silently read as
///   "everything succeeded" to a caller that only checks
///   `failures.is_empty()`.
///
/// Every error that DOES map to a known alias becomes a [`ViewedSyncFailure`]
/// as before — the other aliases in the same request still succeeded (see
/// [`build_viewed_sync_mutations`]'s doc: GitHub does not roll an aliased
/// mutation batch back on one alias's failure).
///
/// Pure (no network), so this is unit-testable directly against a
/// hand-built [`GraphqlResponse`] and `alias_paths` map.
fn map_mutation_errors(
    response: &GraphqlResponse,
    alias_paths: &HashMap<String, String>,
) -> Result<Vec<ViewedSyncFailure>> {
    if response.data.is_null() && !response.errors.is_empty() {
        return Err(Error::Github {
            status: 502,
            message: response.errors[0].message.clone(),
        });
    }

    let mut failures = Vec::new();
    for err in &response.errors {
        match err.path.first().and_then(|alias| alias_paths.get(alias)) {
            Some(path) => failures.push(ViewedSyncFailure {
                path: path.clone(),
                message: err.message.clone(),
            }),
            None => {
                return Err(Error::Github {
                    status: 502,
                    message: err.message.clone(),
                });
            }
        }
    }
    Ok(failures)
}

/// Marks `marks` viewed and `unmarks` un-viewed on PR `pr_node_id`, over
/// however many requests [`MAX_MUTATIONS_PER_REQUEST`]-sized chunks take
/// (aliased mutations within one request; one request after another, not
/// concurrently). Returns every per-path failure — a failing alias doesn't
/// fail the whole call (see [`build_viewed_sync_mutations`]'s doc), so the
/// other paths in the same (or a later) chunk still get applied. A
/// transport/HTTP-level failure (a whole request's own `graphql_at` erring),
/// or a GraphQL-level failure that can't be attributed to individual paths
/// (see [`map_mutation_errors`]), IS propagated as `Err`.
///
/// `marks`/`unmarks` both empty returns `Ok(vec![])` without making any
/// request at all.
pub async fn set_files_viewed(
    token: &str,
    pr_node_id: &str,
    marks: &[String],
    unmarks: &[String],
) -> Result<Vec<ViewedSyncFailure>> {
    set_files_viewed_at(DEFAULT_GRAPHQL_URL, token, pr_node_id, marks, unmarks).await
}

/// Same as [`set_files_viewed`], against `url` instead of the real GitHub
/// GraphQL endpoint — so it can be pointed at a test server.
pub async fn set_files_viewed_at(
    url: &str,
    token: &str,
    pr_node_id: &str,
    marks: &[String],
    unmarks: &[String],
) -> Result<Vec<ViewedSyncFailure>> {
    if marks.is_empty() && unmarks.is_empty() {
        return Ok(Vec::new());
    }

    let items: Vec<(bool, &str)> = marks
        .iter()
        .map(|p| (true, p.as_str()))
        .chain(unmarks.iter().map(|p| (false, p.as_str())))
        .collect();

    let mut failures = Vec::new();
    for chunk in items.chunks(MAX_MUTATIONS_PER_REQUEST) {
        let request = build_viewed_sync_mutations(pr_node_id, chunk);
        let response = graphql_at(url, token, &request.query, request.variables).await?;
        failures.extend(map_mutation_errors(&response, &request.alias_paths)?);
    }
    Ok(failures)
}

/// What [`set_files_viewed`] needs to send to make GitHub's Viewed marks
/// match `local_viewed`, given `remote`'s current state — pure (no
/// network), so the mark/unmark decision is unit-testable on its own. See
/// docs/design.md §16, "照合の規則".
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ViewedSyncPlan {
    pub marks: Vec<String>,
    pub unmarks: Vec<String>,
}

/// Marks a path viewed if it's locally viewed but GitHub doesn't already
/// have it as `Viewed` (i.e. `Unviewed` or `Dismissed` — a push-dismissed
/// file that's still locally viewed is marked again); unmarks a path if
/// GitHub has it `Viewed` but it's not locally viewed. A local path absent
/// from `remote` entirely (not on GitHub's Files changed at all, for
/// whatever reason) is skipped — never sent either way.
pub fn plan_viewed_sync(
    local_viewed: &HashSet<String>,
    remote: &[FileViewedState],
) -> ViewedSyncPlan {
    let mut plan = ViewedSyncPlan::default();
    for f in remote {
        let locally_viewed = local_viewed.contains(&f.path);
        match (locally_viewed, f.state) {
            (true, ViewedState::Viewed) => {}
            (true, ViewedState::Unviewed | ViewedState::Dismissed) => {
                plan.marks.push(f.path.clone())
            }
            (false, ViewedState::Viewed) => plan.unmarks.push(f.path.clone()),
            (false, ViewedState::Unviewed | ViewedState::Dismissed) => {}
        }
    }
    plan
}

// == Review submission (M4 段階 2) =======================================
//
// docs/design.md §16 "レビュー送信": Approve/Request changes/Comment, over
// the same GraphQL machinery as the Viewed-sync calls above. One read query
// ([`pull_request_review_state`], shared by the server's `GET` and `POST`
// review routes) plus two mutations ([`add_review`]/[`submit_pending_review`]
// — GitHub allows only one pending review per user per PR, so a session with
// one already outstanding on GitHub submits it rather than creating a
// second).

/// A pull request review's state, as GitHub reports it — `viewerLatestReview.state`
/// or a mutation's own `pullRequestReview.state`. Serialized snake_case for
/// the wire (`GET`/`POST /api/sessions/{id}/review`'s `state`/`latest.state`
/// fields); deserialized from GitHub's own SCREAMING_SNAKE_CASE GraphQL
/// values directly (no separate parsing step) via serde's split
/// `rename_all`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all(serialize = "snake_case", deserialize = "SCREAMING_SNAKE_CASE"))]
pub enum ReviewDecision {
    Approved,
    ChangesRequested,
    Commented,
    Pending,
    Dismissed,
}

/// The reviewer's own latest review on the pull request (`viewerLatestReview`),
/// as reported by [`pull_request_review_state`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LatestReview {
    pub state: ReviewDecision,
    /// The commit the review was made against (`viewerLatestReview.commit.oid`)
    /// — `None` if GitHub didn't report one (the reviewed commit was force-
    /// pushed away, in GitHub's own experience).
    pub commit_sha: Option<Sha>,
}

/// Derives the value serpiff shows as "the review the viewer last left on
/// this pull request" (a session's `review_state` badge — Issue #80,
/// docs/github-api.md §4) from the same read query's `latestOpinionatedReviews`
/// and `viewerLatestReview`.
///
/// `viewerLatestReview.state` alone is the wrong source for this: GitHub
/// reports the PR's single most recent review there, so an Approve followed
/// by a plain Comment reads back as `COMMENTED` — an earlier Approve/Request
/// changes would silently disappear from the badge. `latestOpinionatedReviews`
/// instead reports each author's latest review that *was* an Approve/Request
/// changes, skipping over any Comment that came after it (verified against
/// the real API 2026-09-22, docs/github-api.md §4) — so a viewer's own node
/// in it, when present, is always the right value.
///
/// `latest_review_state` (`viewerLatestReview.state`, taken *before* it's
/// moved into `ReviewState::latest`) is only consulted when the viewer has
/// no opinionated node: `Commented` passes through (a plain Comment and
/// nothing else), `Approved`/`ChangesRequested` also pass through (the
/// viewer's own opinionated node fell past `latestOpinionatedReviews`'s
/// page cut — see that connection's own doc — so this is a best-effort
/// fallback, still better than showing nothing), and `Dismissed`/`Pending`/
/// `None` map to `None`. `Dismissed` matters: dismissing a review drops its
/// author from `latestOpinionatedReviews` entirely (verified against the
/// real API 2026-09-22, docs/github-api.md §4), so treating "a latest
/// review exists" as good enough — this function's original, buggy shape —
/// mislabeled a dismissed review as `Commented`.
fn viewer_review_badge(
    viewer: &str,
    opinionated: &[ReviewStateOpinionatedNode],
    latest_review_state: Option<ReviewDecision>,
) -> Option<ReviewDecision> {
    if let Some(node) = opinionated
        .iter()
        .find(|n| n.author.as_ref().is_some_and(|a| a.login == viewer))
    {
        return Some(node.state);
    }
    match latest_review_state {
        Some(ReviewDecision::Approved)
        | Some(ReviewDecision::ChangesRequested)
        | Some(ReviewDecision::Commented) => latest_review_state,
        Some(ReviewDecision::Dismissed) | Some(ReviewDecision::Pending) | None => None,
    }
}

/// The reviewer's own pending review on the pull request, if any
/// (`reviews(states:[PENDING], first:1)`) — GitHub allows at most one per
/// user per PR.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingReview {
    /// The pending review's own GraphQL node id, for [`submit_pending_review`].
    pub node_id: String,
    pub comment_count: u32,
}

/// A pull request's review state, as returned by [`pull_request_review_state`]
/// — everything the server's `GET`/`POST /api/sessions/{id}/review` routes
/// need: whether to submit against the tracked head at all (`head_sha`,
/// compared by the caller against the session's own), who's asking and who
/// owns the PR (GitHub refuses to let an author approve/request-changes their
/// own PR), and any review already in progress.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewState {
    /// The PR's GraphQL node id, needed by [`add_review`].
    pub node_id: String,
    /// The PR's current head commit (`headRefOid`).
    pub head_sha: Sha,
    /// The PR author's login.
    pub author: String,
    /// The token's own login (`viewer.login`).
    pub viewer: String,
    pub latest: Option<LatestReview>,
    pub pending: Option<PendingReview>,
    /// The review-state badge to show for the viewer on this pull request
    /// (Issue #80) — [`viewer_review_badge`]'s result over this same
    /// query's `latestOpinionatedReviews`/`viewerLatestReview`. `Some` only
    /// ever holds `Approved`/`ChangesRequested`/`Commented`: `viewerLatestReview`
    /// itself can report `Pending`/`Dismissed` too (a dismissed review in
    /// particular — see [`viewer_review_badge`]'s own doc), but those two
    /// are always mapped to `None` here rather than passed through.
    pub badge: Option<ReviewDecision>,
}

/// The read query docs/design.md §16 "レビュー送信"/§1 verified: the
/// viewer's own login, the PR's node id/head/author, its own latest review,
/// its own pending review if any, and (Issue #80, docs/github-api.md §4)
/// `latestOpinionatedReviews` — each author's latest Approve/Request
/// changes, which [`viewer_review_badge`] filters down to the viewer's own
/// node. `first: 100` on that connection: GitHub doesn't document the
/// order `latestOpinionatedReviews` returns nodes in, so there's no cut
/// that's *guaranteed* to include the viewer's own node — 100 just makes it
/// unlikely in practice. If the viewer's node falls past the cut anyway,
/// [`viewer_review_badge`]'s `latest_review_state` fallback takes over
/// (docs/github-api.md §4). A plain multi-line literal, not `\`-continued —
/// same reasoning as [`PULL_REQUEST_VIEWED_STATE_QUERY`]'s doc.
const PULL_REQUEST_REVIEW_STATE_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!){ viewer { login }
  repository(owner:$owner,name:$name){ pullRequest(number:$number){ id headRefOid author { login }
    viewerLatestReview { state commit { oid } }
    latestOpinionatedReviews(first: 100){ nodes { state author { login } } }
    reviews(states:[PENDING], first:1){ nodes { id comments { totalCount } } } } } }";

#[derive(Debug, Deserialize)]
struct ReviewStateAuthor {
    login: String,
}

#[derive(Debug, Deserialize)]
struct ReviewStateCommit {
    oid: String,
}

#[derive(Debug, Deserialize)]
struct ReviewStateLatestReview {
    state: ReviewDecision,
    commit: Option<ReviewStateCommit>,
}

#[derive(Debug, Deserialize)]
struct ReviewStatePendingComments {
    #[serde(rename = "totalCount")]
    total_count: u32,
}

#[derive(Debug, Deserialize)]
struct ReviewStatePendingNode {
    id: String,
    comments: ReviewStatePendingComments,
}

#[derive(Debug, Deserialize)]
struct ReviewStateReviewsConnection {
    nodes: Vec<ReviewStatePendingNode>,
}

/// One node of `latestOpinionatedReviews` — an author's own latest
/// Approve/Request changes review. See [`viewer_review_badge`].
#[derive(Debug, Deserialize)]
struct ReviewStateOpinionatedNode {
    state: ReviewDecision,
    /// `None` for a deleted GitHub account (same as
    /// [`ReviewStatePullRequest::author`]) — never matches the viewer's
    /// login, so [`viewer_review_badge`] just skips it.
    author: Option<ReviewStateAuthor>,
}

#[derive(Debug, Deserialize)]
struct ReviewStateOpinionatedConnection {
    nodes: Vec<ReviewStateOpinionatedNode>,
}

#[derive(Debug, Deserialize)]
struct ReviewStatePullRequest {
    id: String,
    #[serde(rename = "headRefOid")]
    head_ref_oid: String,
    /// `None` for a deleted GitHub account, per GitHub's own schema —
    /// treated as an empty login (see [`pull_request_review_state_at`])
    /// rather than failing the whole call over it.
    author: Option<ReviewStateAuthor>,
    #[serde(rename = "viewerLatestReview")]
    viewer_latest_review: Option<ReviewStateLatestReview>,
    #[serde(rename = "latestOpinionatedReviews")]
    latest_opinionated_reviews: ReviewStateOpinionatedConnection,
    reviews: ReviewStateReviewsConnection,
}

/// Turns one raw [`GraphqlResponse`] into `(viewer login, pull request)`, or
/// the right [`Error::Github`] — same two-shape distinction as
/// [`parse_pull_request_viewed_state_page`] (a null `pullRequest` is `404`;
/// entirely-null `data` is `502`), plus a third case unique to this query:
/// `pullRequest` resolved but `viewer.login` didn't (shouldn't happen for a
/// valid token, but the response is malformed either way, so this is `502`
/// too rather than an `unwrap`/panic).
fn parse_review_state_response(
    response: &GraphqlResponse,
) -> Result<(String, ReviewStatePullRequest)> {
    if response.data.is_null() && !response.errors.is_empty() {
        return Err(Error::Github {
            status: 502,
            message: response.errors[0].message.clone(),
        });
    }

    let pr_value = response
        .data
        .get("repository")
        .and_then(|r| r.get("pullRequest"))
        .filter(|v| !v.is_null());
    let Some(pr_value) = pr_value else {
        let message = response
            .errors
            .first()
            .map(|e| e.message.clone())
            .unwrap_or_else(|| "pull request not found".to_string());
        return Err(Error::Github {
            status: 404,
            message,
        });
    };

    let viewer_login = response
        .data
        .get("viewer")
        .and_then(|v| v.get("login"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| Error::Github {
            status: 502,
            message: "malformed GraphQL response: missing viewer.login".to_string(),
        })?;

    let pr: ReviewStatePullRequest =
        serde_json::from_value(pr_value.clone()).map_err(|e| Error::Github {
            status: 502,
            message: format!("malformed GraphQL response: {e}"),
        })?;

    Ok((viewer_login, pr))
}

/// Fetches PR `number` of `owner/repo`'s review state: node id, head, author,
/// the token's own latest review, and its own pending review if any. Shared
/// by the server's `GET`/`POST /api/sessions/{id}/review` routes (docs/design.md
/// §16 "レビュー送信") — `POST` calls this a second time right before
/// submitting, to re-check `head_sha` and pick up a pending review.
///
/// Fails with `Error::Github { status: 404, .. }` if the PR doesn't exist,
/// or `Error::Github { status: 502, .. }` for a GraphQL-level failure that
/// isn't specifically "not found" — same rules as
/// [`pull_request_viewed_state`].
pub async fn pull_request_review_state(
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<ReviewState> {
    pull_request_review_state_at(DEFAULT_GRAPHQL_URL, token, owner, repo, number).await
}

/// Same as [`pull_request_review_state`], against `url` instead of the real
/// GitHub GraphQL endpoint — so it can be pointed at a test server.
pub async fn pull_request_review_state_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<ReviewState> {
    let variables = serde_json::json!({ "owner": owner, "name": repo, "number": number });
    let response = graphql_at(url, token, PULL_REQUEST_REVIEW_STATE_QUERY, variables).await?;
    let (viewer, pr) = parse_review_state_response(&response)?;

    let badge = viewer_review_badge(
        &viewer,
        &pr.latest_opinionated_reviews.nodes,
        pr.viewer_latest_review.as_ref().map(|r| r.state),
    );
    let latest = pr.viewer_latest_review.map(|r| LatestReview {
        state: r.state,
        commit_sha: r.commit.and_then(|c| c.oid.parse().ok()),
    });
    let pending = pr.reviews.nodes.into_iter().next().map(|n| PendingReview {
        node_id: n.id,
        comment_count: n.comments.total_count,
    });

    Ok(ReviewState {
        node_id: pr.id,
        head_sha: pr.head_ref_oid.parse()?,
        author: pr.author.map(|a| a.login).unwrap_or_default(),
        viewer,
        latest,
        pending,
        badge,
    })
}

/// What event to submit a review as — `addPullRequestReview`/
/// `submitPullRequestReview`'s own `event` input. Serialized
/// SCREAMING_SNAKE_CASE for building a GraphQL mutation's variables (GitHub's
/// own enum spelling); deserialized snake_case, matching the server's own
/// `POST /api/sessions/{id}/review` request body (`{"event": "approve"}`) —
/// same split `rename_all` as [`ReviewDecision`], mirrored the other way.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all(serialize = "SCREAMING_SNAKE_CASE", deserialize = "snake_case"))]
pub enum ReviewEvent {
    Approve,
    RequestChanges,
    Comment,
}

/// A review just created/submitted by [`add_review`]/[`submit_pending_review`]
/// — the server's `POST /api/sessions/{id}/review` route answers with
/// `state`/`url` alone (no node id on the wire).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubmittedReview {
    pub node_id: String,
    pub state: ReviewDecision,
    pub url: String,
    /// GitHub's `submittedAt` (RFC 3339). `None` for a pending review
    /// ([`add_pending_review`] — not submitted yet) and when GitHub's answer
    /// has no usable value.
    pub submitted_at: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SubmittedReviewNode {
    id: String,
    state: ReviewDecision,
    url: String,
    #[serde(default, rename = "submittedAt")]
    submitted_at: Option<String>,
}

impl From<SubmittedReviewNode> for SubmittedReview {
    fn from(n: SubmittedReviewNode) -> Self {
        SubmittedReview {
            node_id: n.id,
            state: n.state,
            url: n.url,
            submitted_at: n.submitted_at,
        }
    }
}

/// Builds `addPullRequestReview`'s `input` object: `pullRequestId`, `event`,
/// `commitOID`, and `body` — omitted (not sent as `""`) when `body` is empty,
/// per docs/design.md §16 "レビュー送信" ("`body` は空なら省く").
fn build_add_review_input(
    pr_node_id: &str,
    event: ReviewEvent,
    body: &str,
    commit_sha: &Sha,
) -> serde_json::Value {
    let mut input = serde_json::Map::new();
    input.insert("pullRequestId".to_string(), serde_json::json!(pr_node_id));
    input.insert("event".to_string(), serde_json::json!(event));
    input.insert(
        "commitOID".to_string(),
        serde_json::json!(commit_sha.to_string()),
    );
    if !body.is_empty() {
        input.insert("body".to_string(), serde_json::json!(body));
    }
    serde_json::Value::Object(input)
}

/// Builds `submitPullRequestReview`'s `input` object — same `body`-omission
/// rule as [`build_add_review_input`].
fn build_submit_review_input(
    review_node_id: &str,
    event: ReviewEvent,
    body: &str,
) -> serde_json::Value {
    let mut input = serde_json::Map::new();
    input.insert(
        "pullRequestReviewId".to_string(),
        serde_json::json!(review_node_id),
    );
    input.insert("event".to_string(), serde_json::json!(event));
    if !body.is_empty() {
        input.insert("body".to_string(), serde_json::json!(body));
    }
    serde_json::Value::Object(input)
}

const ADD_REVIEW_MUTATION: &str = "
mutation($input:AddPullRequestReviewInput!){
  addPullRequestReview(input:$input){ pullRequestReview { id state url submittedAt } }
}";

const SUBMIT_REVIEW_MUTATION: &str = "
mutation($input:SubmitPullRequestReviewInput!){
  submitPullRequestReview(input:$input){ pullRequestReview { id state url submittedAt } }
}";

/// Turns one review-mutation's raw [`GraphqlResponse`] into a
/// [`SubmittedReview`]. `field` is the mutation's own top-level field
/// (`"addPullRequestReview"`/`"submitPullRequestReview"`).
///
/// The review node in `data` decides success, not the presence of
/// `errors[]`: GitHub can return both at once — the review created, plus an
/// "An internal error occurred, please try again." for some sub-field — and
/// treating that as a failure told the user the review was refused when it
/// had in fact been posted (a second try would post it twice; seen
/// 2026-09-21). Such leftover errors are only logged. With no review node,
/// a non-empty `errors[]` (GitHub validation failures: "Review Can not
/// approve your own pull request", "You need to leave a comment...", the
/// one-pending-review-per-user rule) becomes `Error::Github { status: 422,
/// message }` with the FIRST error's message verbatim, per docs/design.md
/// §16 "レビュー送信" — passed through to the UI as-is rather than paraphrased.
fn parse_review_mutation_response(
    response: &GraphqlResponse,
    field: &str,
) -> Result<SubmittedReview> {
    let node = response
        .data
        .get(field)
        .and_then(|v| v.get("pullRequestReview"))
        .filter(|v| !v.is_null())
        .cloned();
    let Some(node) = node else {
        if let Some(first) = response.errors.first() {
            return Err(Error::Github {
                status: 422,
                message: first.message.clone(),
            });
        }
        return Err(Error::Github {
            status: 502,
            message: format!("malformed GraphQL response: missing {field}.pullRequestReview"),
        });
    };
    if let Some(first) = response.errors.first() {
        tracing::warn!(
            field,
            message = %first.message,
            "GitHub returned the review together with an error; treating the review as posted"
        );
    }
    let node: SubmittedReviewNode = serde_json::from_value(node).map_err(|e| Error::Github {
        status: 502,
        message: format!("malformed GraphQL response: {e}"),
    })?;
    Ok(node.into())
}

/// Creates a new review on `pr_node_id` (no pending review exists yet for
/// this user — see docs/design.md §16 "レビュー送信"), against `commit_sha`
/// (always the session's own tracked head, already checked to match GitHub's
/// `headRefOid` by the caller).
pub async fn add_review(
    token: &str,
    pr_node_id: &str,
    event: ReviewEvent,
    body: &str,
    commit_sha: &Sha,
) -> Result<SubmittedReview> {
    add_review_at(
        DEFAULT_GRAPHQL_URL,
        token,
        pr_node_id,
        event,
        body,
        commit_sha,
    )
    .await
}

/// Same as [`add_review`], against `url` instead of the real GitHub GraphQL
/// endpoint — so it can be pointed at a test server.
pub async fn add_review_at(
    url: &str,
    token: &str,
    pr_node_id: &str,
    event: ReviewEvent,
    body: &str,
    commit_sha: &Sha,
) -> Result<SubmittedReview> {
    let input = build_add_review_input(pr_node_id, event, body, commit_sha);
    let variables = serde_json::json!({ "input": input });
    let response = graphql_at(url, token, ADD_REVIEW_MUTATION, variables).await?;
    parse_review_mutation_response(&response, "addPullRequestReview")
}

/// Submits an existing pending review (`review_node_id`, from
/// [`pull_request_review_state`]'s `pending`) as `event` — GitHub allows only
/// one pending review per user per PR, so this is the path taken whenever
/// one already exists rather than [`add_review`] (docs/design.md §16
/// "レビュー送信").
pub async fn submit_pending_review(
    token: &str,
    review_node_id: &str,
    event: ReviewEvent,
    body: &str,
) -> Result<SubmittedReview> {
    submit_pending_review_at(DEFAULT_GRAPHQL_URL, token, review_node_id, event, body).await
}

/// Same as [`submit_pending_review`], against `url` instead of the real
/// GitHub GraphQL endpoint — so it can be pointed at a test server.
pub async fn submit_pending_review_at(
    url: &str,
    token: &str,
    review_node_id: &str,
    event: ReviewEvent,
    body: &str,
) -> Result<SubmittedReview> {
    let input = build_submit_review_input(review_node_id, event, body);
    let variables = serde_json::json!({ "input": input });
    let response = graphql_at(url, token, SUBMIT_REVIEW_MUTATION, variables).await?;
    parse_review_mutation_response(&response, "submitPullRequestReview")
}

// == Line comments (M4 段階 3) ============================================
//
// docs/design.md §16 "行コメント": a line comment is written straight into
// the reviewer's own GitHub pending review (never stored in serpiff's own
// database — the only local state is an in-progress textarea, kept
// entirely in the web layer). Reads go through
// [`pull_request_pending_comments`] (one GraphQL query, paginated); writes
// through [`add_comment`]/[`update_comment`]/[`delete_comment`] (one
// mutation each).

/// What a review comment/thread is attached to: one line (or range) of the
/// diff, or the whole file (GitHub Web's "Comment on this file",
/// `subjectType: FILE`; docs/design.md §16 "ファイル単位のコメント"). A file
/// comment has no position at all — every position field is `None`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum CommentSubject {
    #[default]
    Line,
    File,
}

impl CommentSubject {
    /// Maps GraphQL's `subjectType`. Anything but `"FILE"` is a line
    /// (GitHub's only other value is `LINE`).
    fn from_graphql(s: &str) -> Self {
        if s == "FILE" {
            CommentSubject::File
        } else {
            CommentSubject::Line
        }
    }
}

/// Which side of a diff a line comment (or the line it's anchored to)
/// belongs to — GitHub's `LEFT`/`RIGHT` (`PullRequestReviewThread.diffSide`,
/// `addPullRequestReviewThread`'s `side` input), mirrored here as a small
/// enum rather than a raw string everywhere it's threaded through.
///
/// Serializes/deserializes as `left`/`right` — serpiff's own wire
/// convention (`GET`/`POST /api/sessions/{id}/comments`) — via serde's
/// `rename_all`; this is deliberately NOT what's sent to/parsed from
/// GitHub's GraphQL API itself, which spells the same two values
/// `LEFT`/`RIGHT`. That mapping is these two free functions
/// ([`diff_side_to_graphql`]/[`parse_diff_side`]), not another serde
/// attribute set on this type, since a GraphQL response's `diffSide` lives
/// nested inside a hand-rolled parse step (see
/// [`assemble_pending_comments`]) rather than behind a `#[derive(Deserialize)]`
/// on this enum itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiffSide {
    Left,
    Right,
}

impl DiffSide {
    /// The lowercase spelling the comments API and the store use.
    pub fn as_str(self) -> &'static str {
        match self {
            DiffSide::Left => "left",
            DiffSide::Right => "right",
        }
    }

    /// The inverse of [`DiffSide::as_str`].
    pub fn parse(s: &str) -> Option<DiffSide> {
        match s {
            "left" => Some(DiffSide::Left),
            "right" => Some(DiffSide::Right),
            _ => None,
        }
    }
}

/// `DiffSide` as GitHub's GraphQL `DiffSide` enum spells it, for a mutation
/// variable (`addPullRequestReviewThread`'s `side` input).
fn diff_side_to_graphql(side: DiffSide) -> &'static str {
    match side {
        DiffSide::Left => "LEFT",
        DiffSide::Right => "RIGHT",
    }
}

/// Parses a GraphQL response's raw `diffSide` string (`"LEFT"`/`"RIGHT"`)
/// into a [`DiffSide`], or a `502` — a value outside those two would mean
/// GitHub's schema changed under us, not anything a caller can act on.
fn parse_diff_side(s: &str) -> Result<DiffSide> {
    match s {
        "LEFT" => Ok(DiffSide::Left),
        "RIGHT" => Ok(DiffSide::Right),
        other => Err(Error::Github {
            status: 502,
            message: format!("malformed GraphQL response: unknown diffSide {other:?}"),
        }),
    }
}

/// One line comment in the reviewer's own pending review, as returned by
/// [`pull_request_pending_comments`]/[`add_comment`], and as served by
/// `GET`/`POST`/`PATCH /api/sessions/{id}/comments` (docs/design.md §16
/// "行コメント").
///
/// `id` is GitHub's own GraphQL node id (`PRRC_…`) — the one deliberate
/// exception to "no node ids on the wire" the rest of this API follows
/// (`ReviewInfo`, `PullRequestViewedState`, ...): a client has to name a
/// specific comment to edit or delete it, and there is no other stable
/// identifier for one. Treated as an opaque string throughout; never
/// parsed or constructed client-side.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingComment {
    pub id: String,
    /// The file's path (same convention as [`FileViewedState::path`]).
    pub path: String,
    /// Line or file comment. For a file comment `side`, `line`, `start_line`
    /// and `original_line` are all `None`.
    pub subject: CommentSubject,
    /// `None` exactly for a file comment.
    pub side: Option<DiffSide>,
    /// The line this comment is anchored to in the CURRENT head, mapped by
    /// GitHub itself as the PR has moved. Always `None` for a file comment.
    /// For a line comment, `None` exactly when `outdated` and
    /// `side` is [`DiffSide::Right`] (a `RIGHT`-side line that no longer
    /// exists in the current diff at all — see docs/design.md §16 "行コメント"'s
    /// §8 push-follow findings; a `LEFT`-side line keeps its `line` even
    /// once outdated, since the base side never moves).
    pub line: Option<u32>,
    /// The first line of a multi-line comment's range, or `None` for a
    /// single-line one (always `None` for a file comment). Stage 3a never creates a multi-line comment itself
    /// (read-only support — docs/design.md §16 "行コメント"'s scope), but one
    /// created via the GitHub Web UI is still read and shown.
    pub start_line: Option<u32>,
    /// The line this comment was originally anchored to when created —
    /// stays put even once `line` goes stale/`None`, so an outdated
    /// comment's UI can still say "was L7". `None` exactly for a file comment.
    pub original_line: Option<u32>,
    /// Whether a later push moved the commented range out of the diff
    /// entirely (GitHub's own `outdated`, taken from the comment itself —
    /// not the thread's `isOutdated`, though the two always agree; see
    /// [`assemble_pending_comments`]).
    pub outdated: bool,
    /// Whether this is a reply to an existing thread (started by someone
    /// else, or by a prior pending/submitted comment of the reviewer's own)
    /// rather than a thread this pending review itself opened. Shown the
    /// same as any other comment, inline at its `line` — docs/design.md §16
    /// "行コメント": no reason to isolate it.
    pub reply: bool,
    pub body: String,
}

/// The reviewer's pending line comments on a pull request, as returned by
/// [`pull_request_pending_comments`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingComments {
    /// The pull request's own GraphQL node id, for [`add_comment`].
    pub node_id: String,
    /// The PR's current head commit (`headRefOid`) — compared by the
    /// caller against the session's own tracked head (`head_matches` on the
    /// `GET`/`POST /api/sessions/{id}/comments` routes).
    pub head_sha: Sha,
    /// Every pending comment, sorted by `(path, file first, line.or(original_line), id)`
    /// — a stable, path-then-position order regardless of the order GitHub
    /// happened to return threads/comments in.
    pub comments: Vec<PendingComment>,
}

/// The read query docs/design.md §16 "行コメント"/§10 specifies: the PR's
/// node id/head, a page of the reviewer's own pending review's comments,
/// and a page of the PR's review threads (which carry the `diffSide` a
/// `PullRequestReviewComment` itself doesn't have — see
/// [`assemble_pending_comments`]). Both connections paginate independently
/// via their own `$commentsAfter`/`$threadsAfter` cursors. A plain
/// multi-line literal, not `\`-continued — same reasoning as
/// [`PULL_REQUEST_VIEWED_STATE_QUERY`]'s doc.
///
/// Trimmed to only the fields actually parsed below: `reviews.nodes` has no
/// `id` (this crate never needs the pending review's own node id — see
/// [`add_comment`], which lets GitHub create/reuse it implicitly), and
/// `reviewThreads.nodes` asks for nothing but `diffSide` and its own
/// `comments`' ids — a thread's own `path`/`line`/`originalLine`/
/// `startLine`/`isOutdated`/`startDiffSide` are all redundant with the
/// COMMENT's equivalent fields (`path`/`line`/`originalLine`/`startLine`/
/// `outdated`), which are used instead — see [`assemble_pending_comments`].
/// A thread's inner `comments` also needs no `state`/`viewerDidAuthor`:
/// every id in `threads` is indexed regardless of whose it is, since only
/// ids that also appear in OUR OWN pending review's `comments` are ever
/// looked up against the resulting map.
const PULL_REQUEST_PENDING_COMMENTS_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!,$commentsAfter:String,$threadsAfter:String){
  repository(owner:$owner,name:$name){pullRequest(number:$number){
    id headRefOid
    reviews(states:[PENDING], first:1){ nodes { comments(first:100, after:$commentsAfter){
      pageInfo{hasNextPage endCursor}
      nodes { id path line originalLine startLine outdated subjectType body replyTo { id } }
    } } }
    reviewThreads(first:100, after:$threadsAfter){ pageInfo{hasNextPage endCursor}
      nodes { diffSide subjectType comments(first:100){ nodes { id } } }
    }
  }}
}";

#[derive(Debug, Deserialize)]
struct PendingCommentsPage {
    id: String,
    #[serde(rename = "headRefOid")]
    head_ref_oid: String,
    reviews: PendingReviewsConnection,
    #[serde(rename = "reviewThreads")]
    review_threads: ReviewThreadsConnection,
}

#[derive(Debug, Deserialize)]
struct PendingReviewsConnection {
    nodes: Vec<PendingReviewNode>,
}

#[derive(Debug, Deserialize)]
struct PendingReviewNode {
    comments: PendingReviewCommentsConnection,
}

#[derive(Debug, Deserialize)]
struct PendingReviewCommentsConnection {
    #[serde(rename = "pageInfo")]
    page_info: PageInfo,
    nodes: Vec<RawPendingComment>,
}

/// One node of `reviews(states:[PENDING]).nodes[0].comments` — everything
/// about a pending comment except its `side`, which only a review THREAD
/// carries (see [`RawReviewThread`]/[`assemble_pending_comments`]).
///
/// `original_line` (and `line`/`startLine`) is nullable on GitHub's side:
/// a **file-level** comment (`subjectType: FILE`, GitHub Web's "Comment on
/// this file") has no line position at all. [`assemble_pending_comments`]
/// keeps it as a [`CommentSubject::File`] comment with every position
/// `None` (docs/design.md §16 "ファイル単位のコメント"). A LINE comment
/// without an `originalLine` is malformed and skipped rather than treated
/// as line `0`.
#[derive(Debug, Deserialize)]
struct RawPendingComment {
    id: String,
    path: String,
    line: Option<u32>,
    #[serde(rename = "originalLine")]
    original_line: Option<u32>,
    #[serde(rename = "startLine")]
    start_line: Option<u32>,
    outdated: bool,
    #[serde(rename = "subjectType")]
    subject_type: String,
    body: String,
    /// Kept as an opaque `Value` (not a typed `{ id: String }`) since only
    /// its presence/absence is read (`reply = replyTo.is_some()`) — no
    /// field of it is ever used.
    #[serde(rename = "replyTo")]
    reply_to: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct ReviewThreadsConnection {
    #[serde(rename = "pageInfo")]
    page_info: PageInfo,
    nodes: Vec<RawReviewThread>,
}

/// One node of `reviewThreads` — only what [`assemble_pending_comments`]
/// actually needs: the side this thread's comments live on, and the ids of
/// every comment in it (a reply is not the thread's first comment, so the
/// full list is fetched — see docs/design.md §16 "行コメント"'s §10 note on
/// this).
#[derive(Debug, Deserialize)]
struct RawReviewThread {
    #[serde(rename = "diffSide")]
    diff_side: String,
    /// `LINE` / `FILE`. A FILE thread's `diffSide` is a meaningless `RIGHT`
    /// (docs/github-api.md §13), so [`assemble_pending_comments`] never
    /// reads it.
    #[serde(rename = "subjectType")]
    subject_type: String,
    comments: RawThreadCommentsConnection,
}

#[derive(Debug, Deserialize)]
struct RawThreadCommentsConnection {
    nodes: Vec<RawThreadComment>,
}

#[derive(Debug, Deserialize)]
struct RawThreadComment {
    id: String,
}

/// Turns one page's raw [`GraphqlResponse`] into the parsed
/// [`PendingCommentsPage`], or the right [`Error::Github`] — same two-shape
/// distinction as [`parse_pull_request_viewed_state_page`] (a null
/// `pullRequest` is `404`; entirely-null `data` is `502`).
///
/// Pure (no network), so it's unit-testable directly against a hand-built
/// [`GraphqlResponse`].
fn parse_pending_comments_page(response: &GraphqlResponse) -> Result<PendingCommentsPage> {
    if response.data.is_null() && !response.errors.is_empty() {
        return Err(Error::Github {
            status: 502,
            message: response.errors[0].message.clone(),
        });
    }

    let pr_value = response
        .data
        .get("repository")
        .and_then(|r| r.get("pullRequest"))
        .filter(|v| !v.is_null());
    let Some(pr_value) = pr_value else {
        let message = response
            .errors
            .first()
            .map(|e| e.message.clone())
            .unwrap_or_else(|| "pull request not found".to_string());
        return Err(Error::Github {
            status: 404,
            message,
        });
    };

    serde_json::from_value(pr_value.clone()).map_err(|e| Error::Github {
        status: 502,
        message: format!("malformed GraphQL response: {e}"),
    })
}

/// `page_info`'s `endCursor` if there's another page to fetch, `None`
/// otherwise — same "`hasNextPage: true` with no `endCursor` is malformed;
/// stop rather than hang" rule as [`pull_request_viewed_state_at`]'s own
/// inline version of this.
fn next_cursor(page_info: PageInfo) -> Option<String> {
    match (page_info.has_next_page, page_info.end_cursor) {
        (true, Some(cursor)) => Some(cursor),
        (true, None) | (false, _) => None,
    }
}

/// Joins a pending review's own comments against the PR's review threads to
/// produce the [`PendingComment`]s [`pull_request_pending_comments`]
/// returns — docs/design.md §16 "行コメント"'s §10 "組み立て": position,
/// `outdated`, and `body` all come from the comment itself; only `side`
/// comes from the thread (a `PullRequestReviewComment` doesn't carry one at
/// all) via a reverse lookup from comment id to thread (a reply is found
/// this way too — it's just another comment id in its parent thread's
/// list, not necessarily the first).
///
/// - **`side` comes from the thread**: every comment in `threads` is
///   indexed by id (not just each thread's first) into a
///   `comment id -> side` map, which `comments` is then looked up against.
/// - **Everything else comes from the comment itself**: `line`/`start_line`/
///   `original_line`/`outdated`/`body` — see [`PendingComment`]'s own doc on
///   why (the comment's `startLine` is `null` for a single-line comment;
///   the thread's own `startLine` isn't, so the thread must not be used for
///   this).
/// - A **file-level** comment (`subject_type == "FILE"`) is kept with
///   `subject: File` and every position (`side`/`line`/`start_line`/
///   `original_line`) `None`; it needs no matching thread (the thread's
///   own `side` is a meaningless `RIGHT` for a FILE thread, docs/github-api.md
///   §13, and is not read). A LINE comment with no `originalLine` is
///   skipped, logged at `warn!`.
/// - A pending comment whose id isn't found in the map (shouldn't happen —
///   every comment belongs to some thread — but `reviewThreads` is a
///   separately-paginated connection that could in principle race a
///   thread being created/resolved between pages) is also logged at
///   `warn!` and dropped, rather than failing the whole read over one
///   stray comment.
/// - Sorted by [`comment_sort_key`]: `(path, file first, line ?? original_line, id)`;
///   file comments of one path keep the order GitHub returned them.
///
/// Pure (no network), so it's unit-testable directly against hand-built
/// `RawPendingComment`/`RawReviewThread` values.
fn assemble_pending_comments(
    comments: Vec<RawPendingComment>,
    threads: &[RawReviewThread],
) -> Result<Vec<PendingComment>> {
    let mut side_by_comment_id: HashMap<&str, DiffSide> = HashMap::new();
    for thread in threads {
        if CommentSubject::from_graphql(&thread.subject_type) == CommentSubject::File {
            continue;
        }
        let side = parse_diff_side(&thread.diff_side)?;
        for comment in &thread.comments.nodes {
            side_by_comment_id.insert(comment.id.as_str(), side);
        }
    }

    let mut result = Vec::with_capacity(comments.len());
    for c in comments {
        if CommentSubject::from_graphql(&c.subject_type) == CommentSubject::File {
            result.push(PendingComment {
                id: c.id,
                path: c.path,
                subject: CommentSubject::File,
                side: None,
                line: None,
                start_line: None,
                original_line: None,
                outdated: c.outdated,
                reply: c.reply_to.is_some(),
                body: c.body,
            });
            continue;
        }
        let Some(original_line) = c.original_line else {
            tracing::warn!(
                comment_id = %c.id,
                path = %c.path,
                "line comment has no originalLine; skipping"
            );
            continue;
        };
        let Some(&side) = side_by_comment_id.get(c.id.as_str()) else {
            tracing::warn!(
                comment_id = %c.id,
                path = %c.path,
                "pending comment has no matching review thread; skipping"
            );
            continue;
        };
        result.push(PendingComment {
            id: c.id,
            path: c.path,
            subject: CommentSubject::Line,
            side: Some(side),
            line: c.line,
            start_line: c.start_line,
            original_line: Some(original_line),
            outdated: c.outdated,
            reply: c.reply_to.is_some(),
            body: c.body,
        });
    }

    result.sort_by(|a, b| {
        comment_sort_key(&a.path, a.subject, a.line, a.original_line, &a.id).cmp(&comment_sort_key(
            &b.path,
            b.subject,
            b.line,
            b.original_line,
            &b.id,
        ))
    });
    Ok(result)
}

/// The order pending comments and threads are served in:
/// `(path, file first, line ?? original_line, id)` (docs/design.md §16
/// "ファイル単位のコメント"). A file comment sorts before every line comment
/// of the same path. File comments of one path carry no `id` in the key: a
/// GraphQL node id's string order is not the creation order, so a stable sort
/// keeps them in the order GitHub returned them (created order), and a thread
/// started from the end of the section stays below the existing ones.
fn comment_sort_key<'a>(
    path: &'a str,
    subject: CommentSubject,
    line: Option<u32>,
    original_line: Option<u32>,
    id: &'a str,
) -> (&'a str, bool, u32, &'a str) {
    if subject == CommentSubject::File {
        return (path, false, 0, "");
    }
    (path, true, line.or(original_line).unwrap_or(0), id)
}

/// One step of [`pull_request_pending_comments_at`]'s `comments`
/// pagination: folds `reviews`' pending-review comments (if the pending
/// review is present — see below) into `comments`, returning the next
/// `commentsAfter` cursor to fetch (`None` when there's nothing further).
///
/// An empty `reviews.nodes` — on the FIRST page, this means there is no
/// pending review at all; on a LATER page, it means one vanished
/// mid-pagination (raced a submit, or a delete of its own last comment,
/// happening elsewhere) — is treated identically: this returns `None`
/// without touching `comments` further, so pagination simply stops with
/// whatever was gathered on earlier pages (possibly nothing at all),
/// rather than erroring the whole read or resetting it to empty.
///
/// Pure (no network), so it's unit-testable directly against hand-built
/// [`PendingReviewsConnection`] values.
fn merge_comments_page(
    comments: &mut Vec<RawPendingComment>,
    reviews: PendingReviewsConnection,
) -> Option<String> {
    let review = reviews.nodes.into_iter().next()?;
    let next = next_cursor(review.comments.page_info);
    comments.extend(review.comments.nodes);
    next
}

/// Same shape as [`merge_comments_page`], for the `reviewThreads`
/// connection — always present on every page (unlike `reviews`, whose
/// presence depends on there being a pending review at all).
///
/// Pure (no network), so it's unit-testable directly against hand-built
/// [`ReviewThreadsConnection`] values.
fn merge_threads_page(
    threads: &mut Vec<RawReviewThread>,
    connection: ReviewThreadsConnection,
) -> Option<String> {
    let next = next_cursor(connection.page_info);
    threads.extend(connection.nodes);
    next
}

/// Fetches the reviewer's own pending line comments on PR `number` of
/// `owner/repo`: the PR's node id/head, and every comment of the reviewer's
/// pending review (if any), joined against the PR's review threads for
/// `side` (see [`assemble_pending_comments`]). Both the pending review's
/// `comments` connection and the PR's `reviewThreads` connection are
/// paginated to exhaustion, independently — via [`merge_comments_page`]/
/// [`merge_threads_page`] — before returning.
///
/// No pending review at all (the common case — most sessions never have
/// one) short-circuits after the first page with `comments: vec![]`,
/// without ever paginating `reviewThreads` any further: its first page was
/// already fetched alongside `reviews` in the one shared request (the
/// query has no way to ask for just one connection), but there's nothing
/// left to join it against once `comments` is known to be permanently
/// empty.
pub async fn pull_request_pending_comments(
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<PendingComments> {
    pull_request_pending_comments_at(DEFAULT_GRAPHQL_URL, token, owner, repo, number).await
}

/// Same as [`pull_request_pending_comments`], against `url` instead of the
/// real GitHub GraphQL endpoint — so it can be pointed at a test server.
pub async fn pull_request_pending_comments_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<PendingComments> {
    let first_variables = serde_json::json!({
        "owner": owner, "name": repo, "number": number,
        "commentsAfter": Option::<String>::None, "threadsAfter": Option::<String>::None,
    });
    let response = graphql_at(
        url,
        token,
        PULL_REQUEST_PENDING_COMMENTS_QUERY,
        first_variables,
    )
    .await?;
    let first_page = parse_pending_comments_page(&response)?;

    let node_id = first_page.id;
    let head_sha: Sha = first_page.head_ref_oid.parse()?;

    let mut raw_comments = Vec::new();
    let mut comments_after = merge_comments_page(&mut raw_comments, first_page.reviews);
    let mut raw_threads = Vec::new();
    let mut threads_after = merge_threads_page(&mut raw_threads, first_page.review_threads);

    if raw_comments.is_empty() && comments_after.is_none() {
        return Ok(PendingComments {
            node_id,
            head_sha,
            comments: Vec::new(),
        });
    }

    // Both connections page independently from here. Every request still
    // asks for both (the query has no way to ask for just one), but a
    // connection that's already exhausted (`None` cursor) has its half of
    // the response simply ignored (`merge_*` isn't called for it at all)
    // rather than re-sent `after: null` and re-appended — which would
    // silently re-fetch, and duplicate, its own first page.
    while comments_after.is_some() || threads_after.is_some() {
        let variables = serde_json::json!({
            "owner": owner, "name": repo, "number": number,
            "commentsAfter": comments_after.clone(), "threadsAfter": threads_after.clone(),
        });
        let response =
            graphql_at(url, token, PULL_REQUEST_PENDING_COMMENTS_QUERY, variables).await?;
        let page = parse_pending_comments_page(&response)?;

        comments_after = match comments_after {
            Some(_) => merge_comments_page(&mut raw_comments, page.reviews),
            None => None,
        };
        threads_after = match threads_after {
            Some(_) => merge_threads_page(&mut raw_threads, page.review_threads),
            None => None,
        };
    }

    let comments = assemble_pending_comments(raw_comments, &raw_threads)?;
    Ok(PendingComments {
        node_id,
        head_sha,
        comments,
    })
}

const ADD_COMMENT_MUTATION: &str = "
mutation($input:AddPullRequestReviewThreadInput!){
  addPullRequestReviewThread(input:$input){ thread { path diffSide
    comments(first:1){ nodes { id line originalLine startLine outdated subjectType body replyTo { id } } }
  } }
}";

/// Builds `addPullRequestReviewThread`'s `input` object. Unlike
/// [`build_add_review_input`]'s `body`, an empty `body` here is sent as-is
/// (never omitted) — GitHub itself accepts an empty comment body (§8), and
/// the server route already rejects one with 400 before this is ever
/// called (docs/design.md §16 "行コメント").
///
/// `start_line`, when `Some`, is sent alongside `startSide` — always the
/// SAME side as `line`'s own `side` (docs/design.md §16 "スレッド": serpiff
/// never creates a comment whose start and end are on different sides,
/// unlike what GitHub itself will accept — §14). `None` omits both fields
/// entirely (a single-line comment), matching how [`AddCommentCommentNode`]
/// reads a single-line comment's own `startLine` back as `null`.
///
/// A file comment ([`CommentTarget::File`]) sends `subjectType: FILE` and
/// NONE of `line`/`side`/`startLine`/`startSide` — sending `line` too makes
/// GitHub create a LINE thread instead (docs/github-api.md §13).
fn build_add_comment_input(
    pr_node_id: &str,
    path: &str,
    target: CommentTarget,
    body: &str,
) -> serde_json::Value {
    let mut input = serde_json::Map::new();
    input.insert("pullRequestId".to_string(), serde_json::json!(pr_node_id));
    input.insert("path".to_string(), serde_json::json!(path));
    match target {
        CommentTarget::Line {
            side,
            line,
            start_line,
        } => {
            input.insert("line".to_string(), serde_json::json!(line));
            input.insert(
                "side".to_string(),
                serde_json::json!(diff_side_to_graphql(side)),
            );
            if let Some(start_line) = start_line {
                input.insert("startLine".to_string(), serde_json::json!(start_line));
                input.insert(
                    "startSide".to_string(),
                    serde_json::json!(diff_side_to_graphql(side)),
                );
            }
        }
        CommentTarget::File => {
            input.insert("subjectType".to_string(), serde_json::json!("FILE"));
        }
    }
    input.insert("body".to_string(), serde_json::json!(body));
    serde_json::Value::Object(input)
}

/// Where [`add_comment`] puts a new comment: a line (or same-side range) of
/// the diff, or the whole file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommentTarget {
    Line {
        side: DiffSide,
        line: u32,
        start_line: Option<u32>,
    },
    File,
}

#[derive(Debug, Deserialize)]
struct AddCommentThreadNode {
    path: String,
    #[serde(rename = "diffSide")]
    diff_side: String,
    comments: AddCommentCommentsConnection,
}

#[derive(Debug, Deserialize)]
struct AddCommentCommentsConnection {
    nodes: Vec<AddCommentCommentNode>,
}

#[derive(Debug, Deserialize)]
struct AddCommentCommentNode {
    id: String,
    line: Option<u32>,
    #[serde(rename = "originalLine")]
    original_line: Option<u32>,
    #[serde(rename = "startLine")]
    start_line: Option<u32>,
    outdated: bool,
    #[serde(rename = "subjectType")]
    subject_type: String,
    body: String,
    #[serde(rename = "replyTo")]
    reply_to: Option<serde_json::Value>,
}

/// Turns `addPullRequestReviewThread`'s raw [`GraphqlResponse`] into the
/// newly created [`PendingComment`] — built straight from the mutation's
/// own response, never a follow-up read (docs/design.md §16 "行コメント").
///
/// The thread node in `data` decides success, same rule as
/// [`parse_review_mutation_response`] ("data のノードで決める"):
///
/// - Thread present: success, even alongside a stray `errors[]` entry
///   (logged at `warn!`, not treated as a failure — same reasoning as
///   review submission).
/// - Thread absent with `errors[]` present: `422` with the first error's
///   message verbatim, same as [`parse_review_mutation_response`].
/// - Thread absent with NO `errors[]` at all: GitHub's own documented
///   behavior for a line outside the range it accepts comments on (§8) —
///   there is no GitHub message to pass through, so this is serpiff's own
///   wording.
///
/// `asked` is what was requested: it only picks the wording of serpiff's own
/// 422 ("that line" / "that file"). The returned comment's `subject` comes
/// from GitHub's own `subjectType` on the created comment.
fn parse_add_comment_response(
    response: &GraphqlResponse,
    asked: CommentSubject,
) -> Result<PendingComment> {
    let thread = response
        .data
        .get("addPullRequestReviewThread")
        .and_then(|v| v.get("thread"))
        .filter(|v| !v.is_null())
        .cloned();
    let Some(thread) = thread else {
        if let Some(first) = response.errors.first() {
            return Err(Error::Github {
                status: 422,
                message: first.message.clone(),
            });
        }
        return Err(Error::Github {
            status: 422,
            message: match asked {
                CommentSubject::Line => "GitHub did not accept a comment on that line",
                CommentSubject::File => "GitHub did not accept a comment on that file",
            }
            .to_string(),
        });
    };
    if let Some(first) = response.errors.first() {
        tracing::warn!(
            message = %first.message,
            "GitHub returned a comment thread together with an error; treating the comment as posted"
        );
    }

    let node: AddCommentThreadNode = serde_json::from_value(thread).map_err(|e| Error::Github {
        status: 502,
        message: format!("malformed GraphQL response: {e}"),
    })?;
    let comment = node
        .comments
        .nodes
        .into_iter()
        .next()
        .ok_or_else(|| Error::Github {
            status: 502,
            message: "malformed GraphQL response: missing thread.comments".to_string(),
        })?;
    let subject = CommentSubject::from_graphql(&comment.subject_type);
    if subject == CommentSubject::File {
        // The thread's own `diffSide` is a meaningless `RIGHT` here
        // (docs/github-api.md §13): not read.
        return Ok(PendingComment {
            id: comment.id,
            path: node.path,
            subject,
            side: None,
            line: None,
            start_line: None,
            original_line: None,
            outdated: comment.outdated,
            reply: comment.reply_to.is_some(),
            body: comment.body,
        });
    }
    let side = parse_diff_side(&node.diff_side)?;
    let Some(original_line) = comment.original_line else {
        return Err(Error::Github {
            status: 502,
            message: "malformed GraphQL response: missing originalLine".to_string(),
        });
    };

    Ok(PendingComment {
        id: comment.id,
        path: node.path,
        subject,
        side: Some(side),
        line: comment.line,
        start_line: comment.start_line,
        original_line: Some(original_line),
        outdated: comment.outdated,
        reply: comment.reply_to.is_some(),
        body: comment.body,
    })
}

/// Adds a comment (on a line, or on the whole file) to `pr_node_id`'s Files
/// changed at `path`, in the reviewer's own pending review (created implicitly by
/// GitHub if one doesn't already exist — no separate "start a review" step;
/// see docs/design.md §16 "行コメント"'s §8 verification). `start_line`
/// (`Some` for a multi-line comment, always the same side as `line`) is the
/// server route's own responsibility to validate against `line` before
/// calling this (docs/design.md §16 "スレッド"); this function just forwards
/// it.
pub async fn add_comment(
    token: &str,
    pr_node_id: &str,
    path: &str,
    target: CommentTarget,
    body: &str,
) -> Result<PendingComment> {
    add_comment_at(DEFAULT_GRAPHQL_URL, token, pr_node_id, path, target, body).await
}

/// Same as [`add_comment`], against `url` instead of the real GitHub
/// GraphQL endpoint — so it can be pointed at a test server.
pub async fn add_comment_at(
    url: &str,
    token: &str,
    pr_node_id: &str,
    path: &str,
    target: CommentTarget,
    body: &str,
) -> Result<PendingComment> {
    let input = build_add_comment_input(pr_node_id, path, target, body);
    let variables = serde_json::json!({ "input": input });
    let response = graphql_at(url, token, ADD_COMMENT_MUTATION, variables).await?;
    let asked = match target {
        CommentTarget::Line { .. } => CommentSubject::Line,
        CommentTarget::File => CommentSubject::File,
    };
    parse_add_comment_response(&response, asked)
}

const UPDATE_COMMENT_MUTATION: &str = "
mutation($input:UpdatePullRequestReviewCommentInput!){
  updatePullRequestReviewComment(input:$input){ pullRequestReviewComment { id } }
}";

/// Turns `updatePullRequestReviewComment`'s raw [`GraphqlResponse`] into
/// `Ok(())`, or the right [`Error::Github`] — same "the node in `data`
/// decides success" rule as [`parse_add_comment_response`], applied through
/// [`parse_edit_mutation_response`] (the one place the edit rule lives; see
/// its doc for the 422/502 split and why there is no custom-message case).
fn parse_update_comment_response(response: &GraphqlResponse) -> Result<()> {
    parse_edit_mutation_response(
        response,
        "updatePullRequestReviewComment",
        "pullRequestReviewComment",
    )
}

/// Edits `comment_id`'s body. Called by both `PATCH /comments` (a pending
/// comment) and `PATCH /threads/.../comments/...` (one of the viewer's own
/// comments, published or pending). Each server route reads the comment's
/// full shape BEFORE calling this — to check it is theirs to edit, and to
/// answer with a complete [`PendingComment`]/[`ThreadComment`] (this
/// mutation's own response can't supply `side`, a `PullRequestReviewComment`
/// never carries one) — and swaps in the new body afterward instead of
/// re-reading; see docs/design.md §16 "行コメント" and "スレッド".
pub async fn update_comment(token: &str, comment_id: &str, body: &str) -> Result<()> {
    update_comment_at(DEFAULT_GRAPHQL_URL, token, comment_id, body).await
}

/// Same as [`update_comment`], against `url` instead of the real GitHub
/// GraphQL endpoint — so it can be pointed at a test server.
pub async fn update_comment_at(url: &str, token: &str, comment_id: &str, body: &str) -> Result<()> {
    let input = serde_json::json!({ "pullRequestReviewCommentId": comment_id, "body": body });
    let variables = serde_json::json!({ "input": input });
    let response = graphql_at(url, token, UPDATE_COMMENT_MUTATION, variables).await?;
    parse_update_comment_response(&response)
}

const DELETE_COMMENT_MUTATION: &str = "
mutation($input:DeletePullRequestReviewCommentInput!){
  deletePullRequestReviewComment(input:$input){ clientMutationId }
}";

/// Deletes `comment_id`. Deleting the last comment of a pending review also
/// deletes the review itself (§8) — nothing serpiff needs to do
/// differently for that case, since it never tracks the review's own node
/// id at all.
pub async fn delete_comment(token: &str, comment_id: &str) -> Result<()> {
    delete_comment_at(DEFAULT_GRAPHQL_URL, token, comment_id).await
}

/// Same as [`delete_comment`], against `url` instead of the real GitHub
/// GraphQL endpoint — so it can be pointed at a test server.
pub async fn delete_comment_at(url: &str, token: &str, comment_id: &str) -> Result<()> {
    let variables = serde_json::json!({ "input": { "id": comment_id } });
    let response = graphql_at(url, token, DELETE_COMMENT_MUTATION, variables).await?;
    if let Some(first) = response.errors.first() {
        return Err(Error::Github {
            status: 422,
            message: first.message.clone(),
        });
    }
    Ok(())
}

// == Review threads (M4 段階 4) ===========================================
//
// docs/design.md §16 "スレッド": the PR's full review threads — published,
// other people's, resolved — rather than just the reviewer's own pending
// comments ([`pull_request_pending_comments`] above, which stage 4b's `GET
// /comments` route still serves; this section's `GET /threads` replaces it
// as the primary read, per docs/design.md §16 "スレッド"). One paginated
// read ([`pull_request_threads`]) plus three mutations
// ([`add_reply`]/[`set_thread_resolved`]/[`add_pending_review`]).

/// One participant of a [`ThreadComment`] — GitHub's `author` (`login`/
/// `avatarUrl`), plus whether it's a bot (`__typename == "Bot"`). A `null`
/// author (a deleted GitHub account) becomes the login `"ghost"` with an
/// empty `avatar_url` — the same word GitHub's OWN web UI shows for a
/// deleted account's comments, not a convention reused from elsewhere in
/// this module: `pull_request_review_state_at` handles a PR's own deleted
/// author differently (an empty login, docs/design.md §16 "レビュー送信") —
/// that's a single PR-level field with no natural placeholder name, whereas
/// a comment author showing up in a list of comments reads better as a
/// named "ghost" than a blank login.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadAuthor {
    pub login: String,
    pub avatar_url: String,
    pub bot: bool,
}

/// One comment within a [`Thread`] — either the thread's opening comment or
/// a reply, shown identically and in the order GitHub returns them
/// (chronological; a reply is simply another comment in the same thread,
/// not a nested reply-to-a-reply structure — GitHub review threads are flat).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadComment {
    pub id: String,
    pub author: ThreadAuthor,
    /// ISO 8601, exactly as GitHub reports it (`createdAt`) — never
    /// reformatted server-side; the web layer parses/relativizes it.
    pub created_at: String,
    pub body: String,
    /// Whether this comment lives in the CURRENT user's own pending review
    /// (`state == "PENDING"`) — editable/deletable by them, and included in
    /// what a submitted review would publish. A comment can be `pending`
    /// regardless of `mine`'s value in principle (GitHub scopes "pending"
    /// per-review, and a review is always the viewer's own — so in
    /// practice `pending` only ever appears alongside `mine == true`, but
    /// the two are read from separate GraphQL fields and kept separate
    /// here rather than assuming that correlation).
    pub pending: bool,
    /// `viewerDidAuthor` — whether the token's own user wrote this comment.
    pub mine: bool,
    /// ISO 8601 `publishedAt` — when the review holding this comment was
    /// submitted (`createdAt` is when the draft was written). `None` for a
    /// pending comment, which GitHub reports as null (docs/design.md §16
    /// "Threads 区画と New の印").
    pub published_at: Option<String>,
    /// Node id (`PRR_…`) of the review this comment belongs to
    /// (`pullRequestReview { id }`), the same value a Conversation review
    /// item carries as its `id` — the web matches threads to reviews by it
    /// (docs/design.md §16 "行コメントとスレッド"). `None` when GitHub
    /// reports no review. A pending comment's review id is passed through
    /// as GitHub returns it.
    pub review_id: Option<String>,
    /// GitHub's `PullRequestReviewComment.url` — the comment's own page
    /// (`…/pull/N#discussion_r…`). The Develop screen's Conversations links
    /// to it where Review has "go to the diff" (docs/design.md §68).
    pub url: String,
}

/// One review thread on a pull request's Files changed — published or
/// pending, the reviewer's own or someone else's, resolved or not. Replaces
/// [`PendingComment`] as the primary shape `GET /api/sessions/{id}/threads`
/// serves (docs/design.md §16 "スレッド"); a [`PendingComment`]-shaped view
/// (stage 3's `GET /comments`, kept working for now) can still be derived
/// from one by picking out its `pending` [`ThreadComment`]s.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Thread {
    /// GitHub's own GraphQL node id (`PRRT_…`) — needed to reply to or
    /// resolve/unresolve this thread ([`add_reply`]/[`set_thread_resolved`]).
    /// Same "no node ids on the wire" exception [`PendingComment::id`]
    /// already is.
    pub id: String,
    pub path: String,
    /// Line or file thread. For a file thread `side`, `line`, `start_line`
    /// and `original_line` are all `None` (GitHub's own `line: 1` /
    /// `diffSide: RIGHT` on such a thread are meaningless and not read).
    pub subject: CommentSubject,
    /// `None` exactly for a file thread.
    pub side: Option<DiffSide>,
    /// The line this thread is anchored to in the CURRENT head, as GitHub
    /// has repositioned it while the PR moved. Always `None` for a file
    /// thread. For a line thread, `None` exactly when
    /// `outdated` and `side` is [`DiffSide::Right`] — same rule as
    /// [`PendingComment::line`].
    pub line: Option<u32>,
    /// The first line of a multi-line thread's range, or `None` for a
    /// single-line one, and always `None` for a file thread. Also `None` for an outdated RIGHT-side thread,
    /// whatever its range was (docs/github-api.md): GitHub nulls both
    /// `line` and `startLine` there.
    pub start_line: Option<u32>,
    /// The line this thread was originally anchored to when created —
    /// stays put even once `line` goes stale/`None`. `None` exactly for a
    /// file thread.
    pub original_line: Option<u32>,
    /// Whether a later push moved the commented range out of the diff
    /// entirely (`isOutdated`). [`assemble_threads`] returns outdated
    /// threads too, published or not — the web decides where to show them
    /// (docs/design.md §16 "outdated の公開済みスレッド（#42）").
    pub outdated: bool,
    pub resolved: bool,
    /// The login that resolved this thread, if `resolved`.
    pub resolved_by: Option<String>,
    /// Whether the viewer can toggle this thread's resolved state at all —
    /// `viewerCanResolve || viewerCanUnresolve` (exactly one of the two is
    /// ever true for a given thread's current state; this collapses them
    /// into the one question the UI actually asks: "show a resolve/unresolve
    /// button here?").
    pub can_resolve: bool,
    /// Every comment in the thread, in the order GitHub returns them
    /// (chronological — the opening comment first, then every reply).
    pub comments: Vec<ThreadComment>,
}

/// A pull request's GraphQL node id, current head, and every line review
/// thread (outdated ones included — see [`assemble_threads`]), as returned
/// by [`pull_request_threads`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Threads {
    /// The PR's GraphQL node id — not currently used by any caller (a
    /// reply/resolve targets a thread or comment id directly, never the
    /// PR itself), but kept for symmetry with [`PendingComments::node_id`]/
    /// [`ReviewState::node_id`] and in case a future caller needs it.
    pub node_id: String,
    pub head_sha: Sha,
    /// `viewerLatestReview.submittedAt` — when the viewer last SUBMITTED a
    /// review (pending ones excluded), `None` if they never have. The
    /// boundary the web uses to mark New comments (§16 "Threads 区画と New の印").
    pub last_review_at: Option<String>,
    /// Every thread (line and file; outdated included), sorted by `(path, file first, line ?? original_line, id)`
    /// — same stable order [`PendingComments::comments`] uses.
    pub threads: Vec<Thread>,
}

/// The read query docs/design.md §16 "スレッド"/§14 verified: the PR's node
/// id/head, and a page of `reviewThreads` with each thread's position,
/// resolved/outdated state, and a page of its own comments. A plain
/// multi-line literal, not `\`-continued — same reasoning as
/// [`PULL_REQUEST_VIEWED_STATE_QUERY`]'s doc.
///
/// The thread's OWN `startLine` is deliberately not requested (only the
/// COMMENT's — see [`assemble_threads`]'s doc on why: `PullRequestReviewThread.startLine`
/// equals `line` even for a single-line thread, the exact trap stage 3
/// already avoided for `PendingComment.start_line` by reading the comment's
/// own field instead — verified m4-design §8/§14). `startDiffSide` IS kept
/// at the thread level: it's what tells a genuine range (both ends on the
/// same side) apart from a GitHub-Web-created mixed-side one (start on
/// `LEFT`, end on `RIGHT`), which serpiff never creates itself but still
/// has to read without misrepresenting its range (see
/// [`assemble_threads`]). `replyTo` is dropped from the comment selection —
/// nothing here parses it (a thread's `comments` are already in
/// chronological order, so no reply-to-id bookkeeping is needed to place
/// one — unlike stage 3's separate pending-review-comments reverse lookup).
const PULL_REQUEST_THREADS_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){pullRequest(number:$number){
    id headRefOid
    viewerLatestReview { submittedAt }
    reviewThreads(first:100, after:$after){ pageInfo{hasNextPage endCursor}
      nodes { id path line originalLine diffSide startDiffSide isResolved isOutdated
        viewerCanResolve viewerCanUnresolve resolvedBy { login } subjectType
        comments(first:100){ pageInfo{hasNextPage}
          nodes { id state body createdAt url publishedAt startLine pullRequestReview { id } author { login avatarUrl __typename } viewerDidAuthor }
        }
      }
    }
  }}
}";

#[derive(Debug, Deserialize)]
struct ThreadsPage {
    id: String,
    #[serde(rename = "headRefOid")]
    head_ref_oid: String,
    #[serde(rename = "reviewThreads")]
    review_threads: RawThreadsConnection,
    /// `null` when the viewer has submitted no review yet.
    #[serde(rename = "viewerLatestReview")]
    viewer_latest_review: Option<RawLatestReview>,
}

#[derive(Debug, Deserialize)]
struct RawLatestReview {
    #[serde(rename = "submittedAt")]
    submitted_at: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawThreadsConnection {
    #[serde(rename = "pageInfo")]
    page_info: PageInfo,
    nodes: Vec<RawThread>,
}

/// `pageInfo{hasNextPage}` alone (no `endCursor` — see
/// [`PULL_REQUEST_THREADS_QUERY`]'s comments connection, which never
/// paginates further; [`assemble_threads`] just warns when this is `true`).
/// A separate type from [`PageInfo`] because that one's `end_cursor` is
/// non-optional-on-the-wire (always requested alongside `hasNextPage`
/// wherever [`PageInfo`] itself is used) and would fail to deserialize
/// against a response that never asked for it.
#[derive(Debug, Deserialize)]
struct RawThreadCommentsPageInfo {
    #[serde(rename = "hasNextPage")]
    has_next_page: bool,
}

/// One `author`/`resolvedBy`-shaped GraphQL object with just a `login` —
/// used for `resolvedBy` (which has no `avatarUrl`/`__typename`); a
/// comment's own `author` is [`RawCommentAuthor`] instead (more fields).
#[derive(Debug, Deserialize)]
struct RawLogin {
    login: String,
}

#[derive(Debug, Deserialize)]
struct RawCommentAuthor {
    login: String,
    #[serde(rename = "avatarUrl")]
    avatar_url: String,
    #[serde(rename = "__typename")]
    typename: String,
}

/// One node of `reviewThreads` — the thread's own position/state fields,
/// plus a page of its `comments`. No `start_line` here — see
/// [`PULL_REQUEST_THREADS_QUERY`]'s own doc on why [`Thread::start_line`]
/// is instead read off the opening comment ([`RawFullThreadComment::start_line`]).
#[derive(Debug, Deserialize)]
struct RawThread {
    id: String,
    path: String,
    line: Option<u32>,
    #[serde(rename = "originalLine")]
    original_line: Option<u32>,
    #[serde(rename = "diffSide")]
    diff_side: String,
    /// The side the range STARTS on, for a multi-line thread — `None` for
    /// a single-line one. Compared against `diff_side` (the side it ENDS
    /// on) in [`assemble_threads`] to detect a mixed-side range.
    #[serde(rename = "startDiffSide")]
    start_diff_side: Option<String>,
    #[serde(rename = "isResolved")]
    is_resolved: bool,
    #[serde(rename = "isOutdated")]
    is_outdated: bool,
    #[serde(rename = "viewerCanResolve")]
    viewer_can_resolve: bool,
    #[serde(rename = "viewerCanUnresolve")]
    viewer_can_unresolve: bool,
    #[serde(rename = "resolvedBy")]
    resolved_by: Option<RawLogin>,
    #[serde(rename = "subjectType")]
    subject_type: String,
    comments: RawFullThreadCommentsConnection,
}

#[derive(Debug, Deserialize)]
struct RawFullThreadCommentsConnection {
    #[serde(rename = "pageInfo")]
    page_info: RawThreadCommentsPageInfo,
    nodes: Vec<RawFullThreadComment>,
}

#[derive(Debug, Deserialize)]
struct RawFullThreadComment {
    id: String,
    state: String,
    body: String,
    #[serde(rename = "createdAt")]
    created_at: String,
    /// The comment's own GitHub URL; empty if a response omits it.
    #[serde(default)]
    url: String,
    /// `null` for a pending comment.
    #[serde(rename = "publishedAt")]
    published_at: Option<String>,
    /// The first line of a multi-line comment's range, `None` for a
    /// single-line one — the COMMENT's own field, not the thread's (see
    /// [`PULL_REQUEST_THREADS_QUERY`]'s doc). Only the OPENING comment's
    /// value is used ([`assemble_threads`] reads `comments.nodes[0]`);
    /// every reply also carries its parent thread's own range here, so
    /// this field is simply unused on every comment after the first.
    #[serde(rename = "startLine")]
    start_line: Option<u32>,
    /// The review this comment belongs to (`pullRequestReview { id }`);
    /// `null` (or absent) when GitHub reports none.
    #[serde(rename = "pullRequestReview")]
    pull_request_review: Option<RawCommentReview>,
    author: Option<RawCommentAuthor>,
    #[serde(rename = "viewerDidAuthor")]
    viewer_did_author: bool,
}

#[derive(Debug, Deserialize)]
struct RawCommentReview {
    id: String,
}

/// Turns a raw GraphQL `author` (or `resolvedBy`) object into `(login,
/// avatar_url, bot)`, treating a `null` author as the login `"ghost"` with
/// an empty avatar — see [`ThreadAuthor`]'s own doc.
fn resolve_comment_author(author: Option<RawCommentAuthor>) -> (String, String, bool) {
    match author {
        Some(a) => {
            let bot = a.typename == "Bot";
            (a.login, a.avatar_url, bot)
        }
        None => ("ghost".to_string(), String::new(), false),
    }
}

/// Turns raw `reviewThreads` nodes into the [`Thread`]s
/// [`pull_request_threads`] returns — docs/design.md §16 "スレッド"'s
/// assembly rules:
///
/// - **A FILE thread** (`subjectType: FILE`, GitHub Web's "Comment on this
///   file") is kept with `subject: File` and every position `None`. The
///   thread's own `line: 1` / `diffSide: RIGHT` are meaningless for it
///   (docs/github-api.md §13) and are not read.
/// - **Keep an outdated thread** (`isOutdated`), published or not: it is
///   returned as is, with `outdated` set, and the web decides where to show
///   it (docs/design.md §16 "outdated の公開済みスレッド（#42）").
/// - **`can_resolve`** = `viewerCanResolve || viewerCanUnresolve`.
/// - **`start_line`** is read off the OPENING comment's own `startLine`
///   (`comments.nodes[0]`), never the thread's own `startLine` field (not
///   even requested — see [`PULL_REQUEST_THREADS_QUERY`]'s doc: the
///   thread's own field equals `line` even for a single-line thread, which
///   would make every thread look like a range). A **mixed-side** range
///   (`startDiffSide != diffSide` — a GitHub-Web-created range whose start
///   and end are on opposite sides of the diff; serpiff never creates one
///   itself, see docs/design.md §16 "スレッド"/§14) is reported as
///   `start_line: None` instead of a value that would misrepresent it as a
///   same-side range: a missing `start_line` degrades a range down to
///   "single line at `line`", which is closer to the truth than a
///   same-side range spanning a different pair of lines than the thread
///   actually spans.
/// - A thread whose `comments.pageInfo.hasNextPage` is `true` (more than
///   100 comments) is logged at `warn!` and kept with just its first 100 —
///   no per-thread pagination (docs/design.md §16 "スレッド": an
///   intentionally rare case, not worth a second round trip per thread).
/// - Sorted by [`comment_sort_key`] (`(path, file first, line ?? original_line, id)`; file threads of
///   one path keep the order GitHub returned them) — same stable order [`assemble_pending_comments`] uses.
///
/// Pure (no network), so it's unit-testable directly against hand-built
/// [`RawThread`] values.
fn assemble_threads(raw_threads: Vec<RawThread>) -> Result<Vec<Thread>> {
    let mut result = Vec::with_capacity(raw_threads.len());
    for t in raw_threads {
        let subject = CommentSubject::from_graphql(&t.subject_type);
        let (side, line, start_line, original_line) = if subject == CommentSubject::File {
            (None, None, None, None)
        } else {
            let Some(original_line) = t.original_line else {
                tracing::warn!(
                    thread_id = %t.id,
                    path = %t.path,
                    "line thread has no originalLine; skipping"
                );
                continue;
            };
            let side = parse_diff_side(&t.diff_side)?;
            // A mixed-side range's `start_line` is dropped — see this
            // function's own doc above.
            let mixed_side = t
                .start_diff_side
                .as_deref()
                .is_some_and(|s| s != t.diff_side);
            let start_line = if mixed_side {
                None
            } else {
                t.comments.nodes.first().and_then(|c| c.start_line)
            };
            (Some(side), t.line, start_line, Some(original_line))
        };

        if t.comments.page_info.has_next_page {
            tracing::warn!(
                thread_id = %t.id,
                path = %t.path,
                "thread has more than 100 comments; keeping only the first 100"
            );
        }

        let comments: Vec<ThreadComment> = t
            .comments
            .nodes
            .into_iter()
            .map(|c| {
                let pending = c.state == "PENDING";
                let (login, avatar_url, bot) = resolve_comment_author(c.author);
                ThreadComment {
                    id: c.id,
                    author: ThreadAuthor {
                        login,
                        avatar_url,
                        bot,
                    },
                    created_at: c.created_at,
                    body: c.body,
                    pending,
                    mine: c.viewer_did_author,
                    published_at: c.published_at,
                    review_id: c.pull_request_review.map(|r| r.id),
                    url: c.url,
                }
            })
            .collect();

        result.push(Thread {
            id: t.id,
            path: t.path,
            subject,
            side,
            line,
            start_line,
            original_line,
            outdated: t.is_outdated,
            resolved: t.is_resolved,
            resolved_by: t.resolved_by.map(|r| r.login),
            can_resolve: t.viewer_can_resolve || t.viewer_can_unresolve,
            comments,
        });
    }

    result.sort_by(|a, b| {
        comment_sort_key(&a.path, a.subject, a.line, a.original_line, &a.id).cmp(&comment_sort_key(
            &b.path,
            b.subject,
            b.line,
            b.original_line,
            &b.id,
        ))
    });
    Ok(result)
}

/// Turns one page's raw [`GraphqlResponse`] into the parsed [`ThreadsPage`],
/// or the right [`Error::Github`] — same two-shape distinction as
/// [`parse_pull_request_viewed_state_page`].
fn parse_threads_page(response: &GraphqlResponse) -> Result<ThreadsPage> {
    if response.data.is_null() && !response.errors.is_empty() {
        return Err(Error::Github {
            status: 502,
            message: response.errors[0].message.clone(),
        });
    }

    let pr_value = response
        .data
        .get("repository")
        .and_then(|r| r.get("pullRequest"))
        .filter(|v| !v.is_null());
    let Some(pr_value) = pr_value else {
        let message = response
            .errors
            .first()
            .map(|e| e.message.clone())
            .unwrap_or_else(|| "pull request not found".to_string());
        return Err(Error::Github {
            status: 404,
            message,
        });
    };

    serde_json::from_value(pr_value.clone()).map_err(|e| Error::Github {
        status: 502,
        message: format!("malformed GraphQL response: {e}"),
    })
}

/// Fetches PR `number` of `owner/repo`'s node id, head commit, and every
/// line review thread, outdated ones included (see [`assemble_threads`]), paginating `reviewThreads`
/// until exhausted.
pub async fn pull_request_threads(
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<Threads> {
    pull_request_threads_at(DEFAULT_GRAPHQL_URL, token, owner, repo, number).await
}

/// Same as [`pull_request_threads`], against `url` instead of the real
/// GitHub GraphQL endpoint — so it can be pointed at a test server.
pub async fn pull_request_threads_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<Threads> {
    let mut node_id: Option<String> = None;
    let mut head_sha: Option<Sha> = None;
    let mut last_review_at: Option<String> = None;
    let mut raw_threads = Vec::new();
    let mut after: Option<String> = None;

    loop {
        let variables = serde_json::json!({
            "owner": owner, "name": repo, "number": number, "after": after,
        });
        let response = graphql_at(url, token, PULL_REQUEST_THREADS_QUERY, variables).await?;
        let page = parse_threads_page(&response)?;

        // Every page carries the same `viewerLatestReview`; the first
        // page's value is the one used (§16 "Threads 区画と New の印").
        if after.is_none() {
            last_review_at = page.viewer_latest_review.and_then(|r| r.submitted_at);
        }
        node_id.get_or_insert(page.id);
        head_sha.get_or_insert(page.head_ref_oid.parse()?);
        raw_threads.extend(page.review_threads.nodes);

        match next_cursor(page.review_threads.page_info) {
            Some(cursor) => after = Some(cursor),
            None => break,
        }
    }

    let threads = assemble_threads(raw_threads)?;
    Ok(Threads {
        node_id: node_id.expect("set on the first (and every) page"),
        head_sha: head_sha.expect("set on the first (and every) page"),
        last_review_at,
        threads,
    })
}

const ADD_REPLY_MUTATION: &str = "
mutation($input:AddPullRequestReviewThreadReplyInput!){
  addPullRequestReviewThreadReply(input:$input){ comment { id state body createdAt url publishedAt pullRequestReview { id }
    author { login avatarUrl __typename } viewerDidAuthor } }
}";

const DELETE_REVIEW_MUTATION: &str = "
mutation($input:DeletePullRequestReviewInput!){
  deletePullRequestReview(input:$input){ pullRequestReview { id } }
}";

/// Turns `addPullRequestReviewThreadReply`'s raw [`GraphqlResponse`] into a
/// [`ThreadComment`] — the comment node in `data` decides success, same
/// rule as [`parse_add_comment_response`]/[`parse_review_mutation_response`]
/// ("data のノードで決める").
fn parse_add_reply_response(response: &GraphqlResponse) -> Result<ThreadComment> {
    let node = response
        .data
        .get("addPullRequestReviewThreadReply")
        .and_then(|v| v.get("comment"))
        .filter(|v| !v.is_null())
        .cloned();
    let Some(node) = node else {
        if let Some(first) = response.errors.first() {
            return Err(Error::Github {
                status: 422,
                message: first.message.clone(),
            });
        }
        return Err(Error::Github {
            status: 502,
            message: "malformed GraphQL response: missing addPullRequestReviewThreadReply.comment"
                .to_string(),
        });
    };
    if let Some(first) = response.errors.first() {
        tracing::warn!(
            message = %first.message,
            "GitHub returned a reply comment together with an error; treating the reply as posted"
        );
    }

    let raw: RawFullThreadComment = serde_json::from_value(node).map_err(|e| Error::Github {
        status: 502,
        message: format!("malformed GraphQL response: {e}"),
    })?;
    let pending = raw.state == "PENDING";
    let (login, avatar_url, bot) = resolve_comment_author(raw.author);
    Ok(ThreadComment {
        id: raw.id,
        author: ThreadAuthor {
            login,
            avatar_url,
            bot,
        },
        created_at: raw.created_at,
        body: raw.body,
        pending,
        mine: raw.viewer_did_author,
        published_at: raw.published_at,
        review_id: raw.pull_request_review.map(|r| r.id),
        url: raw.url,
    })
}

/// Replies to `thread_id` with `body`, explicitly into `review_id` (a
/// pending review's own node id). GitHub itself would join the reviewer's
/// existing pending review implicitly even without this (docs/design.md
/// §16 "スレッド"'s §14 verification), and publish the reply immediately if
/// there were none — but serpiff's own rule is that a reply always lands
/// in a pending review, never published on the spot, so `review_id` is
/// passed explicitly rather than relying on the implicit join: if the
/// pending review named by `review_id` has vanished between the server
/// route's own read and this call (submitted or deleted from elsewhere —
/// e.g. the GitHub Web UI — in that window), GitHub answers with an
/// `errors[]` `422` instead of silently publishing the reply, which is
/// exactly the outcome `routes::comments::post_reply` (the only caller)
/// exists to prevent. That route is what guarantees a pending review
/// exists (creating one on demand) before this is ever called.
pub async fn add_reply(
    token: &str,
    thread_id: &str,
    review_id: &str,
    body: &str,
) -> Result<ThreadComment> {
    add_reply_at(DEFAULT_GRAPHQL_URL, token, thread_id, review_id, body).await
}

/// Same as [`add_reply`], against `url` instead of the real GitHub GraphQL
/// endpoint — so it can be pointed at a test server.
pub async fn add_reply_at(
    url: &str,
    token: &str,
    thread_id: &str,
    review_id: &str,
    body: &str,
) -> Result<ThreadComment> {
    let input = build_add_reply_input(thread_id, review_id, body);
    let variables = serde_json::json!({ "input": input });
    let response = graphql_at(url, token, ADD_REPLY_MUTATION, variables).await?;
    parse_add_reply_response(&response)
}

/// Builds `addPullRequestReviewThreadReply`'s `input` object — always
/// including `pullRequestReviewId` (see [`add_reply`]'s own doc on why:
/// making the target review explicit turns a vanished-pending-review race
/// into a `422` instead of a silently published reply).
fn build_add_reply_input(thread_id: &str, review_id: &str, body: &str) -> serde_json::Value {
    serde_json::json!({
        "pullRequestReviewThreadId": thread_id,
        "pullRequestReviewId": review_id,
        "body": body,
    })
}

/// Deletes review `review_id` — used only as the best-effort cleanup path
/// in `routes::comments::post_reply`: when that route itself created a
/// pending review (via [`add_pending_review`]) because none existed yet,
/// and the reply that was supposed to go into it then fails, this removes
/// the now-empty pending review again rather than leaving one behind on
/// GitHub with nothing in it (docs/design.md §16 "スレッド"). A failure
/// here is itself only logged by the caller, not propagated — the reply's
/// own error is what the client needs to see.
pub async fn delete_review(token: &str, review_id: &str) -> Result<()> {
    delete_review_at(DEFAULT_GRAPHQL_URL, token, review_id).await
}

/// Same as [`delete_review`], against `url` instead of the real GitHub
/// GraphQL endpoint — so it can be pointed at a test server.
pub async fn delete_review_at(url: &str, token: &str, review_id: &str) -> Result<()> {
    let variables = serde_json::json!({ "input": { "pullRequestReviewId": review_id } });
    let response = graphql_at(url, token, DELETE_REVIEW_MUTATION, variables).await?;
    if let Some(first) = response.errors.first() {
        return Err(Error::Github {
            status: 422,
            message: first.message.clone(),
        });
    }
    Ok(())
}

/// A thread's resolved state, right after [`set_thread_resolved`] toggled
/// it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadResolution {
    pub resolved: bool,
    pub resolved_by: Option<String>,
}

const RESOLVE_THREAD_MUTATION: &str = "
mutation($input:ResolveReviewThreadInput!){
  resolveReviewThread(input:$input){ thread { isResolved resolvedBy { login } } }
}";

const UNRESOLVE_THREAD_MUTATION: &str = "
mutation($input:UnresolveReviewThreadInput!){
  unresolveReviewThread(input:$input){ thread { isResolved resolvedBy { login } } }
}";

#[derive(Debug, Deserialize)]
struct RawThreadResolution {
    #[serde(rename = "isResolved")]
    is_resolved: bool,
    #[serde(rename = "resolvedBy")]
    resolved_by: Option<RawLogin>,
}

/// Turns one resolve/unresolve mutation's raw [`GraphqlResponse`] into a
/// [`ThreadResolution`] — same "the node in `data` decides success" rule as
/// the other mutations in this module. `field` is the mutation's own
/// top-level field (`"resolveReviewThread"`/`"unresolveReviewThread"`).
fn parse_thread_resolution_response(
    response: &GraphqlResponse,
    field: &str,
) -> Result<ThreadResolution> {
    let node = response
        .data
        .get(field)
        .and_then(|v| v.get("thread"))
        .filter(|v| !v.is_null())
        .cloned();
    let Some(node) = node else {
        if let Some(first) = response.errors.first() {
            return Err(Error::Github {
                status: 422,
                message: first.message.clone(),
            });
        }
        return Err(Error::Github {
            status: 502,
            message: format!("malformed GraphQL response: missing {field}.thread"),
        });
    };
    if let Some(first) = response.errors.first() {
        tracing::warn!(
            field,
            message = %first.message,
            "GitHub returned the resolved thread together with an error; treating it as applied"
        );
    }

    let raw: RawThreadResolution = serde_json::from_value(node).map_err(|e| Error::Github {
        status: 502,
        message: format!("malformed GraphQL response: {e}"),
    })?;
    Ok(ThreadResolution {
        resolved: raw.is_resolved,
        resolved_by: raw.resolved_by.map(|r| r.login),
    })
}

/// Resolves or unresolves `thread_id`, immediately (no pending-review
/// concept for this mutation — docs/design.md §16 "スレッド"'s §14
/// verification). The server route lets GitHub's own `viewerCanResolve`/
/// `viewerCanUnresolve` refusal (when the caller lacks permission) surface
/// as a plain 422, same as every other GraphQL validation error in this
/// module.
pub async fn set_thread_resolved(
    token: &str,
    thread_id: &str,
    resolved: bool,
) -> Result<ThreadResolution> {
    set_thread_resolved_at(DEFAULT_GRAPHQL_URL, token, thread_id, resolved).await
}

/// Same as [`set_thread_resolved`], against `url` instead of the real
/// GitHub GraphQL endpoint — so it can be pointed at a test server.
pub async fn set_thread_resolved_at(
    url: &str,
    token: &str,
    thread_id: &str,
    resolved: bool,
) -> Result<ThreadResolution> {
    let (mutation, field) = if resolved {
        (RESOLVE_THREAD_MUTATION, "resolveReviewThread")
    } else {
        (UNRESOLVE_THREAD_MUTATION, "unresolveReviewThread")
    };
    let variables = serde_json::json!({ "input": { "threadId": thread_id } });
    let response = graphql_at(url, token, mutation, variables).await?;
    parse_thread_resolution_response(&response, field)
}

/// Creates a pending (no `event`) review on `pr_node_id` — used only to
/// guarantee one exists right before [`add_reply`], per docs/design.md §16
/// "スレッド": a reply with no pending review is published immediately by
/// GitHub, but serpiff's own rule is that every write goes through the
/// pending review, so the server route creates one on demand rather than
/// letting a reply auto-publish. Reuses [`ADD_REVIEW_MUTATION`]/
/// [`parse_review_mutation_response`] — the response shape is identical to
/// [`add_review`]'s, just with no `event`/`body`/`commitOID` in the input.
pub async fn add_pending_review(token: &str, pr_node_id: &str) -> Result<SubmittedReview> {
    add_pending_review_at(DEFAULT_GRAPHQL_URL, token, pr_node_id).await
}

/// Same as [`add_pending_review`], against `url` instead of the real GitHub
/// GraphQL endpoint — so it can be pointed at a test server.
pub async fn add_pending_review_at(
    url: &str,
    token: &str,
    pr_node_id: &str,
) -> Result<SubmittedReview> {
    let variables = serde_json::json!({ "input": { "pullRequestId": pr_node_id } });
    let response = graphql_at(url, token, ADD_REVIEW_MUTATION, variables).await?;
    parse_review_mutation_response(&response, "addPullRequestReview")
}

// == Conversation (M4 段階 5, #41, docs/design.md §16 "Conversation") ======
//
// The PR's own description (body/author/createdAt), every kept review, and
// every issue (Conversation-tab) comment — merged into one time-ordered
// list by the pure `assemble_conversation`. Reads go through
// `pull_request_conversation` (one GraphQL query, `reviews`/`comments` each
// paginated on their own cursor); writes through `add_issue_comment`
// (`addComment`, docs/github-api.md §7).

/// One review or one issue-comment item in a PR's Conversation tab, as
/// [`assemble_conversation`] assembles them and [`pull_request_conversation`]
/// returns. Internally tagged (`type: "review" | "comment"`) on the wire —
/// matches docs/design.md §16 "Conversation"'s `ConversationItem` shape
/// except for `body_rendered`, which isn't a field here at all: the server
/// route adds it alongside `body` at response time, same as
/// `ThreadCommentResponse` does for `ThreadComment` — this type stays a thin
/// wrapper over GitHub's own shape (docs/design.md §19 "Markdown").
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ConversationItem {
    Review {
        /// GitHub's own GraphQL node id (`PRR_…`) of the review.
        id: String,
        state: ConversationReviewState,
        author: ThreadAuthor,
        /// ISO 8601, exactly as GitHub reports it (`submittedAt`) — never
        /// reformatted server-side, same convention as
        /// `ThreadComment::created_at`.
        submitted_at: String,
        body: String,
        /// `viewerDidAuthor` — whether the token's own user wrote this review.
        mine: bool,
    },
    Comment {
        /// GitHub's own GraphQL node id (`IC_…`) of the issue comment.
        id: String,
        author: ThreadAuthor,
        created_at: String,
        body: String,
        mine: bool,
    },
}

/// A review's state, restricted to the four serpiff ever KEEPS —
/// `PullRequestReviewState::PENDING` never reaches this far
/// ([`assemble_conversation`] drops it outright, docs/design.md §16
/// "Conversation"). Serializes as `approved`/`changes_requested`/
/// `commented`/`dismissed` — serpiff's own wire convention (not GitHub's
/// own `SCREAMING_SNAKE_CASE`; the mapping from GitHub's raw string lives in
/// [`assemble_conversation`]'s own match, not a serde attribute on the raw
/// GraphQL type).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationReviewState {
    Approved,
    ChangesRequested,
    Commented,
    Dismissed,
}

/// The PR's own description — body, author, and creation time — as
/// [`pull_request_conversation`] returns it. The server route adds
/// `body_rendered` alongside `body`, same as [`ConversationItem`]'s own doc.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConversationDescription {
    pub author: ThreadAuthor,
    pub created_at: String,
    pub body: String,
}

/// A pull request's description plus every kept [`ConversationItem`], as
/// returned by [`pull_request_conversation`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Conversation {
    pub description: ConversationDescription,
    pub items: Vec<ConversationItem>,
}

/// The read query docs/design.md §16 "Conversation" specifies: the PR's own
/// `body`/`createdAt`/`author` (requested on every page but only kept from
/// the first — a handful of cheap scalar fields on the same node already
/// being paginated, not worth gating), and a page each of `reviews`/
/// `comments` (IssueComment), each on its OWN cursor (`$reviewsAfter`/
/// `$commentsAfter`) — same two-cursor shape
/// [`PULL_REQUEST_PENDING_COMMENTS_QUERY`] uses for `reviews`/`reviewThreads`.
///
/// Unlike that query, a side that's already finished paging is NOT
/// re-requested on later pages at all: `$wantReviews`/`$wantComments`
/// (`Boolean!`) gate each connection with `@include(if: …)`, and
/// [`pull_request_conversation_at`] flips the matching flag to `false` the
/// moment that side's `hasNextPage` goes false, rather than continuing to
/// send `after: null` for it and discarding the (duplicate first-page)
/// response the way [`pull_request_pending_comments_at`] does. Chosen
/// because docs/design.md §16 "Conversation" spells this out explicitly
/// ("進み切った側はそれ以降のページで取らない" — stricter than
/// `PENDING_COMMENTS`'s "request both, ignore what's already done"), and
/// `@include` is GraphQL's ordinary tool for "don't even ask for this field
/// this time" — a second, near-identical query string would work too, but
/// would duplicate every other field in this one for no benefit.
const PULL_REQUEST_CONVERSATION_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!,$reviewsAfter:String,$commentsAfter:String,$wantReviews:Boolean!,$wantComments:Boolean!){
  repository(owner:$owner,name:$name){pullRequest(number:$number){
    body createdAt author{login avatarUrl __typename}
    reviews(first:100, after:$reviewsAfter) @include(if:$wantReviews){
      pageInfo{hasNextPage endCursor}
      nodes{ id state body submittedAt author{login avatarUrl __typename} viewerDidAuthor }
    }
    comments(first:100, after:$commentsAfter) @include(if:$wantComments){
      pageInfo{hasNextPage endCursor}
      nodes{ id body createdAt author{login avatarUrl __typename} viewerDidAuthor }
    }
  }}
}";

#[derive(Debug, Deserialize)]
struct ConversationPage {
    body: String,
    #[serde(rename = "createdAt")]
    created_at: String,
    author: Option<RawCommentAuthor>,
    /// Absent (not merely `null`) whenever `$wantReviews` was `false` on
    /// this page — `@include(if: false)` omits the field from the response
    /// entirely, hence `Option` + `#[serde(default)]` rather than a plain
    /// nullable field.
    #[serde(default)]
    reviews: Option<ConversationConnection<RawConversationReview>>,
    /// Same reasoning as `reviews` above, gated by `$wantComments`.
    #[serde(default)]
    comments: Option<ConversationConnection<RawConversationComment>>,
}

/// One page of either `reviews` or `comments` — the two connections
/// [`PULL_REQUEST_CONVERSATION_QUERY`] pages independently share this same
/// `{ pageInfo, nodes }` shape, so a single generic type (and
/// [`merge_conversation_side`] below) serves both instead of two
/// near-identical structs/functions.
#[derive(Debug, Deserialize)]
struct ConversationConnection<T> {
    #[serde(rename = "pageInfo")]
    page_info: PageInfo,
    nodes: Vec<T>,
}

/// One node of `reviews` — everything [`assemble_conversation`] needs.
#[derive(Debug, Deserialize)]
struct RawConversationReview {
    id: String,
    state: String,
    body: String,
    /// `null` for a `PENDING` review (never submitted) — every other state
    /// always carries one. [`assemble_conversation`] drops `PENDING` before
    /// this could ever matter; any OTHER state that somehow arrives with a
    /// `null` `submittedAt` is warned about and dropped too (shouldn't
    /// happen — defensive only).
    #[serde(rename = "submittedAt")]
    submitted_at: Option<String>,
    author: Option<RawCommentAuthor>,
    #[serde(rename = "viewerDidAuthor")]
    viewer_did_author: bool,
}

/// One node of `comments` (IssueComment) — the same shape `addComment`'s
/// own mutation response is parsed into (see [`parse_add_issue_comment_response`]).
#[derive(Debug, Deserialize)]
struct RawConversationComment {
    id: String,
    body: String,
    #[serde(rename = "createdAt")]
    created_at: String,
    author: Option<RawCommentAuthor>,
    #[serde(rename = "viewerDidAuthor")]
    viewer_did_author: bool,
}

/// One step of [`pull_request_conversation_at`]'s per-side pagination:
/// folds `conn`'s nodes into `acc` and returns the next cursor to request
/// for this side, or `None` once it's exhausted — same shape
/// [`merge_comments_page`]/[`merge_threads_page`] use for
/// `PULL_REQUEST_PENDING_COMMENTS_QUERY`'s two connections, generalized
/// over `T` (`RawConversationReview`/`RawConversationComment`) since both
/// sides here page identically.
///
/// `conn` is `None` exactly when the caller asked for this side
/// (`$wantReviews`/`$wantComments` was `true`) but the response didn't
/// carry it anyway — shouldn't happen (the query always answers a
/// connection it was asked for), so this is a `502` naming `what`
/// (`"reviews"`/`"comments"`) rather than a silent no-op.
///
/// Pure (no network), so it's unit-testable directly against hand-built
/// [`ConversationConnection`] values.
fn merge_conversation_side<T>(
    acc: &mut Vec<T>,
    conn: Option<ConversationConnection<T>>,
    what: &str,
) -> Result<Option<String>> {
    let connection = conn.ok_or_else(|| Error::Github {
        status: 502,
        message: format!("malformed GraphQL response: missing {what}"),
    })?;
    let next = next_cursor(connection.page_info);
    acc.extend(connection.nodes);
    Ok(next)
}

/// Turns raw `reviews`/`comments` nodes into the time-ordered
/// [`ConversationItem`]s [`pull_request_conversation`] returns —
/// docs/design.md §16 "Conversation"'s assembly rules:
///
/// - **Drop every `PENDING` review** — the viewer's own pending review, if
///   any, is handled entirely on the "行コメント"/"スレッド" side of this
///   module; Conversation only ever shows submitted reviews.
/// - **Keep a `COMMENTED` review even when its body is blank** (empty or
///   whitespace-only) — GitHub represents a review that's nothing but line
///   comments (or a reply typed straight into a thread) this way
///   (docs/github-api.md §7: the large majority of `COMMENTED` reviews
///   observed in practice). The web needs it as the anchor under which the
///   review's threads are shown, matched by [`ThreadComment::review_id`]
///   (docs/design.md §16 "行コメントとスレッド"), and decides itself how to
///   draw a body-less one. `APPROVED`/`CHANGES_REQUESTED`/`DISMISSED` are
///   kept regardless of body, as always.
/// - **Sort by time then id**: a review by `submitted_at`, a comment by
///   `created_at`, merged into one list and compared as plain strings — safe
///   because GitHub always reports both in the same zero-padded RFC 3339 UTC
///   form (`"…Z"`), so lexicographic order already IS chronological order
///   (the same reason this module never parses these into a real
///   `DateTime` anywhere else). Ties (identical timestamp) break on id for
///   a stable order.
/// - **Author mapping**: [`resolve_comment_author`] — a `null` author
///   becomes the login `"ghost"`, `__typename == "Bot"` becomes `bot`, same
///   as every other comment/review author in this module.
/// - **`mine`**: `viewerDidAuthor`, copied straight through.
///
/// Pure (no network), so it's unit-testable directly against hand-built
/// `RawConversationReview`/`RawConversationComment` values.
fn assemble_conversation(
    reviews: Vec<RawConversationReview>,
    comments: Vec<RawConversationComment>,
) -> Vec<ConversationItem> {
    let mut items = Vec::with_capacity(reviews.len() + comments.len());
    for r in reviews {
        let state = match r.state.as_str() {
            "PENDING" => continue,
            "COMMENTED" => ConversationReviewState::Commented,
            "APPROVED" => ConversationReviewState::Approved,
            "CHANGES_REQUESTED" => ConversationReviewState::ChangesRequested,
            "DISMISSED" => ConversationReviewState::Dismissed,
            other => {
                tracing::warn!(
                    review_id = %r.id,
                    state = other,
                    "unknown review state; skipping"
                );
                continue;
            }
        };
        let Some(submitted_at) = r.submitted_at else {
            tracing::warn!(review_id = %r.id, "kept review has no submittedAt; skipping");
            continue;
        };
        let (login, avatar_url, bot) = resolve_comment_author(r.author);
        items.push(ConversationItem::Review {
            id: r.id,
            state,
            author: ThreadAuthor {
                login,
                avatar_url,
                bot,
            },
            submitted_at,
            body: r.body,
            mine: r.viewer_did_author,
        });
    }
    for c in comments {
        let (login, avatar_url, bot) = resolve_comment_author(c.author);
        items.push(ConversationItem::Comment {
            id: c.id,
            author: ThreadAuthor {
                login,
                avatar_url,
                bot,
            },
            created_at: c.created_at,
            body: c.body,
            mine: c.viewer_did_author,
        });
    }

    items.sort_by(|a, b| conversation_sort_key(a).cmp(&conversation_sort_key(b)));
    items
}

/// `(time, id)` for [`assemble_conversation`]'s sort — see that function's
/// own doc on why a plain string comparison of the timestamp is safe.
fn conversation_sort_key(item: &ConversationItem) -> (&str, &str) {
    match item {
        ConversationItem::Review {
            submitted_at, id, ..
        } => (submitted_at.as_str(), id.as_str()),
        ConversationItem::Comment { created_at, id, .. } => (created_at.as_str(), id.as_str()),
    }
}

/// Turns one page's raw [`GraphqlResponse`] into the parsed
/// [`ConversationPage`], or the right [`Error::Github`] — same two-shape
/// distinction as [`parse_threads_page`]/[`parse_pending_comments_page`].
fn parse_conversation_page(response: &GraphqlResponse) -> Result<ConversationPage> {
    if response.data.is_null() && !response.errors.is_empty() {
        return Err(Error::Github {
            status: 502,
            message: response.errors[0].message.clone(),
        });
    }

    let pr_value = response
        .data
        .get("repository")
        .and_then(|r| r.get("pullRequest"))
        .filter(|v| !v.is_null());
    let Some(pr_value) = pr_value else {
        let message = response
            .errors
            .first()
            .map(|e| e.message.clone())
            .unwrap_or_else(|| "pull request not found".to_string());
        return Err(Error::Github {
            status: 404,
            message,
        });
    };

    serde_json::from_value(pr_value.clone()).map_err(|e| Error::Github {
        status: 502,
        message: format!("malformed GraphQL response: {e}"),
    })
}

/// Fetches PR `number` of `owner/repo`'s description and every kept
/// [`ConversationItem`] (see [`assemble_conversation`]), paginating
/// `reviews`/`comments` independently until each is exhausted — see
/// [`PULL_REQUEST_CONVERSATION_QUERY`]'s own doc on why an exhausted side is
/// never requested again.
pub async fn pull_request_conversation(
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<Conversation> {
    pull_request_conversation_at(DEFAULT_GRAPHQL_URL, token, owner, repo, number).await
}

/// Same as [`pull_request_conversation`], against `url` instead of the real
/// GitHub GraphQL endpoint — so it can be pointed at a test server.
pub async fn pull_request_conversation_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<Conversation> {
    let mut description: Option<ConversationDescription> = None;
    let mut raw_reviews = Vec::new();
    let mut raw_comments = Vec::new();
    let mut reviews_after: Option<String> = None;
    let mut comments_after: Option<String> = None;
    let mut want_reviews = true;
    let mut want_comments = true;

    loop {
        let variables = serde_json::json!({
            "owner": owner, "name": repo, "number": number,
            "reviewsAfter": reviews_after, "commentsAfter": comments_after,
            "wantReviews": want_reviews, "wantComments": want_comments,
        });
        let response = graphql_at(url, token, PULL_REQUEST_CONVERSATION_QUERY, variables).await?;
        let page = parse_conversation_page(&response)?;

        if description.is_none() {
            let (login, avatar_url, bot) = resolve_comment_author(page.author);
            description = Some(ConversationDescription {
                author: ThreadAuthor {
                    login,
                    avatar_url,
                    bot,
                },
                created_at: page.created_at,
                body: page.body,
            });
        }

        if want_reviews {
            match merge_conversation_side(&mut raw_reviews, page.reviews, "reviews")? {
                Some(cursor) => reviews_after = Some(cursor),
                None => want_reviews = false,
            }
        }
        if want_comments {
            match merge_conversation_side(&mut raw_comments, page.comments, "comments")? {
                Some(cursor) => comments_after = Some(cursor),
                None => want_comments = false,
            }
        }

        if !want_reviews && !want_comments {
            break;
        }
    }

    let items = assemble_conversation(raw_reviews, raw_comments);
    Ok(Conversation {
        description: description.expect("set on the first page"),
        items,
    })
}

/// The read query behind [`pull_request_node_id`]: just the PR's own `id`,
/// nothing else. A dedicated query rather than reusing
/// [`pull_request_review_state`] the way `routes::comments::post_comment`
/// reuses it for [`add_comment`]'s `pullRequestId` — that route also needs
/// `pull_request_review_state`'s `head_sha` for its own head-match check, so
/// the extra fields aren't wasted there. `post_conversation_comment` checks
/// neither head nor anything else `pull_request_review_state` carries
/// (author/viewer/latest review/pending review/badge), so reusing it here
/// would mean a parse failure in any ONE of those unrelated fields could
/// turn a plain Conversation comment post into a `502` — this query asks
/// GitHub for nothing beyond what `addComment`'s `subjectId` actually needs.
const PULL_REQUEST_NODE_ID_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){pullRequest(number:$number){ id }}
}";

#[derive(Debug, Deserialize)]
struct PullRequestNodeIdPage {
    id: String,
}

/// Turns one page's raw [`GraphqlResponse`] into the PR's node id, or the
/// right [`Error::Github`] — same two-shape distinction as
/// [`parse_conversation_page`]/[`parse_threads_page`].
fn parse_pull_request_node_id_response(response: &GraphqlResponse) -> Result<String> {
    if response.data.is_null() && !response.errors.is_empty() {
        return Err(Error::Github {
            status: 502,
            message: response.errors[0].message.clone(),
        });
    }

    let pr_value = response
        .data
        .get("repository")
        .and_then(|r| r.get("pullRequest"))
        .filter(|v| !v.is_null());
    let Some(pr_value) = pr_value else {
        let message = response
            .errors
            .first()
            .map(|e| e.message.clone())
            .unwrap_or_else(|| "pull request not found".to_string());
        return Err(Error::Github {
            status: 404,
            message,
        });
    };

    let page: PullRequestNodeIdPage =
        serde_json::from_value(pr_value.clone()).map_err(|e| Error::Github {
            status: 502,
            message: format!("malformed GraphQL response: {e}"),
        })?;
    Ok(page.id)
}

/// Fetches PR `number` of `owner/repo`'s own GraphQL node id — nothing else
/// (see [`PULL_REQUEST_NODE_ID_QUERY`]'s own doc on why this exists
/// alongside [`pull_request_review_state`]).
pub async fn pull_request_node_id(
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<String> {
    pull_request_node_id_at(DEFAULT_GRAPHQL_URL, token, owner, repo, number).await
}

/// Same as [`pull_request_node_id`], against `url` instead of the real
/// GitHub GraphQL endpoint — so it can be pointed at a test server.
pub async fn pull_request_node_id_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<String> {
    let variables = serde_json::json!({ "owner": owner, "name": repo, "number": number });
    let response = graphql_at(url, token, PULL_REQUEST_NODE_ID_QUERY, variables).await?;
    parse_pull_request_node_id_response(&response)
}

const PULL_REQUEST_TITLE_BODY_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){pullRequest(number:$number){ title body }}
}";

/// A pull request's title and description, as `(title, body)` — what
/// Suggestions hands the model as context (docs/design.md §24 "入力").
#[derive(Debug, Deserialize)]
struct PullRequestTitleBody {
    title: String,
    /// GitHub sends `""` for an empty description; `null` is tolerated.
    #[serde(default)]
    body: Option<String>,
}

/// Turns the raw [`GraphqlResponse`] into the PR's `(title, body)` — same
/// two-shape distinction as [`parse_pull_request_node_id_response`].
fn parse_pull_request_title_body_response(response: &GraphqlResponse) -> Result<(String, String)> {
    if response.data.is_null() && !response.errors.is_empty() {
        return Err(Error::Github {
            status: 502,
            message: response.errors[0].message.clone(),
        });
    }
    let pr_value = response
        .data
        .get("repository")
        .and_then(|r| r.get("pullRequest"))
        .filter(|v| !v.is_null());
    let Some(pr_value) = pr_value else {
        let message = response
            .errors
            .first()
            .map(|e| e.message.clone())
            .unwrap_or_else(|| "pull request not found".to_string());
        return Err(Error::Github {
            status: 404,
            message,
        });
    };
    let pr: PullRequestTitleBody =
        serde_json::from_value(pr_value.clone()).map_err(|e| Error::Github {
            status: 502,
            message: format!("malformed GraphQL response: {e}"),
        })?;
    Ok((pr.title, pr.body.unwrap_or_default()))
}

/// Fetches PR `number` of `owner/repo`'s title and description
/// (docs/design.md §24 "入力"): nothing else, no comments or reviews.
/// Takes the GraphQL endpoint `url` (the server passes the real one, or a
/// test server's).
pub async fn pull_request_title_body_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<(String, String)> {
    let variables = serde_json::json!({ "owner": owner, "name": repo, "number": number });
    let response = graphql_at(url, token, PULL_REQUEST_TITLE_BODY_QUERY, variables).await?;
    parse_pull_request_title_body_response(&response)
}

const ADD_ISSUE_COMMENT_MUTATION: &str = "
mutation($input:AddCommentInput!){
  addComment(input:$input){ commentEdge { node {
    id body createdAt author{login avatarUrl __typename} viewerDidAuthor
  } } }
}";

/// Turns `addComment`'s raw [`GraphqlResponse`] into a `Comment`
/// [`ConversationItem`] — the comment node in `data` decides success, same
/// "data のノードで決める" rule as every other mutation in this module.
/// docs/github-api.md §7: an empty body comes back as `data.addComment:
/// null` alongside `errors[0].message == "Body cannot be blank"` — this
/// checks `addComment` ITSELF for null (not just its nested `commentEdge`),
/// matching the shape GitHub was actually observed to return.
fn parse_add_issue_comment_response(response: &GraphqlResponse) -> Result<ConversationItem> {
    let node = response
        .data
        .get("addComment")
        .filter(|v| !v.is_null())
        .and_then(|v| v.get("commentEdge"))
        .and_then(|v| v.get("node"))
        .filter(|v| !v.is_null())
        .cloned();
    let Some(node) = node else {
        if let Some(first) = response.errors.first() {
            return Err(Error::Github {
                status: 422,
                message: first.message.clone(),
            });
        }
        return Err(Error::Github {
            status: 502,
            message: "malformed GraphQL response: missing addComment.commentEdge.node".to_string(),
        });
    };
    if let Some(first) = response.errors.first() {
        tracing::warn!(
            message = %first.message,
            "GitHub returned a comment together with an error; treating the comment as posted"
        );
    }

    let raw: RawConversationComment = serde_json::from_value(node).map_err(|e| Error::Github {
        status: 502,
        message: format!("malformed GraphQL response: {e}"),
    })?;
    let (login, avatar_url, bot) = resolve_comment_author(raw.author);
    Ok(ConversationItem::Comment {
        id: raw.id,
        author: ThreadAuthor {
            login,
            avatar_url,
            bot,
        },
        created_at: raw.created_at,
        body: raw.body,
        mine: raw.viewer_did_author,
    })
}

/// Posts `body` to `pr_node_id`'s Conversation tab (`addComment`) — always
/// published immediately, no pending-review concept here (docs/design.md
/// §16 "Conversation": unlike a line comment/reply, this isn't anchored to
/// a review at all).
pub async fn add_issue_comment(
    token: &str,
    pr_node_id: &str,
    body: &str,
) -> Result<ConversationItem> {
    add_issue_comment_at(DEFAULT_GRAPHQL_URL, token, pr_node_id, body).await
}

/// Same as [`add_issue_comment`], against `url` instead of the real GitHub
/// GraphQL endpoint — so it can be pointed at a test server.
pub async fn add_issue_comment_at(
    url: &str,
    token: &str,
    pr_node_id: &str,
    body: &str,
) -> Result<ConversationItem> {
    let variables = serde_json::json!({ "input": { "subjectId": pr_node_id, "body": body } });
    let response = graphql_at(url, token, ADD_ISSUE_COMMENT_MUTATION, variables).await?;
    parse_add_issue_comment_response(&response)
}

const UPDATE_ISSUE_COMMENT_MUTATION: &str = "
mutation($input:UpdateIssueCommentInput!){
  updateIssueComment(input:$input){ issueComment { id } }
}";

const UPDATE_REVIEW_BODY_MUTATION: &str = "
mutation($input:UpdatePullRequestReviewInput!){
  updatePullRequestReview(input:$input){ pullRequestReview { id } }
}";

/// Turns an edit mutation's raw [`GraphqlResponse`] into `Ok(())`, or the
/// right [`Error::Github`] — the same "the node in `data` decides success"
/// rule as [`parse_add_comment_response`]: `data.<field>.<node>` present
/// means applied (a stray `errors[]` is only logged); absent with `errors[]`
/// is GitHub's refusal (`422`, e.g. docs/github-api.md §7's blank body);
/// absent with neither is a malformed response (`502`) — GitHub has no
/// documented "silently refuses with no error" outcome for an edit the way
/// it does for a new comment's line (§8), so there is no custom-message
/// fallback. Shared by [`parse_update_comment_response`] and the
/// Conversation edits ([`update_issue_comment`], [`update_review_body`]).
fn parse_edit_mutation_response(
    response: &GraphqlResponse,
    field: &str,
    node_field: &str,
) -> Result<()> {
    let node = response
        .data
        .get(field)
        .filter(|v| !v.is_null())
        .and_then(|v| v.get(node_field))
        .filter(|v| !v.is_null());
    if node.is_some() {
        if let Some(first) = response.errors.first() {
            tracing::warn!(
                message = %first.message,
                "GitHub returned an edited node together with an error; treating the edit as applied"
            );
        }
        return Ok(());
    }
    if let Some(first) = response.errors.first() {
        return Err(Error::Github {
            status: 422,
            message: first.message.clone(),
        });
    }
    Err(Error::Github {
        status: 502,
        message: format!("malformed GraphQL response: missing {field}.{node_field}"),
    })
}

/// Edits the body of the Conversation comment `comment_id` (`IC_…`,
/// `updateIssueComment`). The server route reads the Conversation FIRST to
/// check the comment is `mine` and answers with the pre-read item carrying
/// the new body, so nothing is returned here (docs/design.md §16
/// "Conversation" "自分の項目の編集").
pub async fn update_issue_comment(token: &str, comment_id: &str, body: &str) -> Result<()> {
    update_issue_comment_at(DEFAULT_GRAPHQL_URL, token, comment_id, body).await
}

/// Same as [`update_issue_comment`], against `url` instead of the real
/// GitHub GraphQL endpoint — so it can be pointed at a test server.
pub async fn update_issue_comment_at(
    url: &str,
    token: &str,
    comment_id: &str,
    body: &str,
) -> Result<()> {
    let variables = serde_json::json!({ "input": { "id": comment_id, "body": body } });
    let response = graphql_at(url, token, UPDATE_ISSUE_COMMENT_MUTATION, variables).await?;
    parse_edit_mutation_response(&response, "updateIssueComment", "issueComment")
}

const DELETE_ISSUE_COMMENT_MUTATION: &str = "
mutation($input:DeleteIssueCommentInput!){
  deleteIssueComment(input:$input){ clientMutationId }
}";

/// Deletes the Conversation comment `comment_id` (`IC_…`,
/// `deleteIssueComment`). The server route reads the Conversation FIRST to
/// check the comment is `mine` (docs/design.md §16 "Conversation" "自分の
/// コメントの削除"), so nothing is returned here. A GitHub refusal is `422`.
pub async fn delete_issue_comment(token: &str, comment_id: &str) -> Result<()> {
    delete_issue_comment_at(DEFAULT_GRAPHQL_URL, token, comment_id).await
}

/// Same as [`delete_issue_comment`], against `url` instead of the real
/// GitHub GraphQL endpoint — so it can be pointed at a test server.
pub async fn delete_issue_comment_at(url: &str, token: &str, comment_id: &str) -> Result<()> {
    let variables = serde_json::json!({ "input": { "id": comment_id } });
    let response = graphql_at(url, token, DELETE_ISSUE_COMMENT_MUTATION, variables).await?;
    if let Some(first) = response.errors.first() {
        return Err(Error::Github {
            status: 422,
            message: first.message.clone(),
        });
    }
    Ok(())
}

/// Edits the body of the already-submitted review `review_id` (`PRR_…`,
/// `updatePullRequestReview`); its state is unchanged (docs/github-api.md
/// §7). Same read-first contract as [`update_issue_comment`].
pub async fn update_review_body(token: &str, review_id: &str, body: &str) -> Result<()> {
    update_review_body_at(DEFAULT_GRAPHQL_URL, token, review_id, body).await
}

/// Same as [`update_review_body`], against `url` instead of the real GitHub
/// GraphQL endpoint — so it can be pointed at a test server.
pub async fn update_review_body_at(
    url: &str,
    token: &str,
    review_id: &str,
    body: &str,
) -> Result<()> {
    let variables =
        serde_json::json!({ "input": { "pullRequestReviewId": review_id, "body": body } });
    let response = graphql_at(url, token, UPDATE_REVIEW_BODY_MUTATION, variables).await?;
    parse_edit_mutation_response(&response, "updatePullRequestReview", "pullRequestReview")
}

// == Pull request picker (Issue #81) =====================================
//
// docs/design.md §1 "新規セッションフォーム": lets the user pick a pull
// request instead of typing its number. Three GitHub search queries (review
// requested / authored by / assigned to the viewer), fetched together as one
// GraphQL request via three aliased `search` fields — verified against the
// real API 2026-09-22 (the assigned query 2026-10-06), docs/github-api.md §5.

/// One participant of a [`PullRequestSummary`] — GitHub's `author`
/// (`login`/`avatarUrl`) on a search result. A `null` author (a deleted
/// GitHub account) becomes `None` on [`PullRequestSummary::author`] rather
/// than a placeholder login — unlike [`ThreadAuthor`]'s "ghost" convention,
/// there's no comment body sitting next to it that a placeholder name would
/// read naturally alongside; the web side just omits the avatar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PullRequestListAuthor {
    pub login: String,
    pub avatar_url: String,
}

/// One pull request as listed by [`pull_request_picker`] — enough for the
/// new-session form to render a row (number, title, author, staleness,
/// draft) without a second round trip per PR.
///
/// No `Serialize`: unlike [`PullRequestListAuthor`] (embedded as-is in
/// `routes::repos::PullRequestPickerEntry`), a value of this type never
/// reaches the wire directly — the server route destructures each one into
/// its own `PullRequestPickerEntry` (adding `session_id`, which only the
/// store, not GitHub, can answer) rather than serializing this struct
/// itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestSummary {
    pub number: u64,
    pub title: String,
    pub draft: bool,
    /// ISO 8601, exactly as GitHub reports it — the web side relativizes it
    /// (`lib/relativeTime.ts`), same convention as [`ThreadComment::created_at`].
    pub updated_at: String,
    /// `None` for a deleted GitHub account.
    pub author: Option<PullRequestListAuthor>,
    /// docs/design.md §1「PR の検索」: closed / merged PRs are listed too.
    pub state: PullRequestListState,
    /// The first 10 labels (`labels(first: 10)`).
    pub labels: Vec<PullRequestListLabel>,
    /// The PR's total label count (`labels.totalCount`), so a caller can tell
    /// a truncated `labels` from the whole set.
    pub labels_total: u32,
    /// `None` when the repository has no review requirement and nothing was
    /// reviewed yet (GitHub's `reviewDecision: null`).
    pub review_decision: Option<PullRequestReviewDecision>,
}

/// A listed pull request's state (docs/design.md §1「PR の検索」): `merged`
/// when GitHub says `merged`, else `closed` for `CLOSED`, else `open`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestListState {
    Open,
    Closed,
    Merged,
}

/// One label chip of a listed PR; `color` is GitHub's hex without `#`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PullRequestListLabel {
    pub name: String,
    pub color: String,
}

/// GitHub's `reviewDecision` of a listed PR.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PullRequestReviewDecision {
    Approved,
    ChangesRequested,
    ReviewRequired,
}

/// The three groups [`pull_request_picker`] returns — kept apart rather than
/// one tagged list, since the server route serves them as three separate JSON
/// arrays (`review_requested`/`yours`/`assigned`) and a PR appearing in more than one
/// group is expected, not deduplicated (docs/design.md §1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestPickerLists {
    /// Open PRs with a review requested from the viewer
    /// (`review-requested:@me`), newest-updated first (`sort:updated-desc`,
    /// same as [`yours`](Self::yours)'s own query) — without an explicit
    /// sort, GitHub's `search` defaults to best-match order
    /// (docs/github-api.md §5), which has no relation to the relative
    /// timestamp each row shows and would make `first: 20`'s truncation
    /// arbitrary rather than "the 20 most recently updated".
    pub review_requested: Vec<PullRequestSummary>,
    /// GitHub's own total match count for the review-requested search
    /// (`search.issueCount`) — independent of how many nodes actually came
    /// back (capped at `first: 20`), so a caller can tell truncation apart
    /// from "this is everything" (docs/design.md §1: shown on the picker's
    /// section label past that point).
    pub review_requested_total: u32,
    /// Open PRs authored by the viewer (`author:@me`), newest-updated
    /// first — drafts included and NOT sorted down (docs/design.md §1: the
    /// viewer reviews their own drafts before requesting review, so they're
    /// a common, expected sight here).
    pub yours: Vec<PullRequestSummary>,
    /// Same as [`review_requested_total`](Self::review_requested_total), for
    /// [`yours`](Self::yours).
    pub yours_total: u32,
    /// Open PRs assigned to the viewer (`assignee:@me`), newest-updated
    /// first. Not filtered against the other two groups, so a PR can appear
    /// here and there too (docs/design.md §1 "Assigned").
    pub assigned: Vec<PullRequestSummary>,
    /// Same as [`review_requested_total`](Self::review_requested_total), for
    /// [`assigned`](Self::assigned).
    pub assigned_total: u32,
}

/// The fields of a `... on PullRequest` search row, shared by the picker's
/// query and the review-request chip's ([`review_requests`], docs/design.md
/// §34) so [`RawPrSearchNode`] reads both the same way. A macro (not a
/// `const`) because `concat!` only takes literals.
macro_rules! pr_search_fields {
    () => {
        "number title isDraft updatedAt author{login avatarUrl}"
    };
}

/// [`pr_search_fields!`] plus what the picker's two-line row shows (docs/design.md
/// §1「PR の検索」): used by the picker and its search, not by
/// [`review_requests`] — that query is `first: 50`, and a nested
/// `labels(first: 10)` would roughly double its cost for fields it drops.
macro_rules! pr_picker_fields {
    () => {
        "number title isDraft updatedAt author{login avatarUrl} state merged reviewDecision labels(first: 10){ totalCount nodes{ name color } }"
    };
}

/// What only the review-request query adds to a search row (docs/design.md
/// §34 「Dismiss と新規」): the repository the row belongs to, the PR's
/// `createdAt`, whether it is from a fork (`isCrossRepository`, §45), its head
/// commit and base branch (`headRefOid` / `baseRefName`, for the prefetch of
/// docs/design.md §50) and its last 5 review-requested events, from which
/// [`requested_at`] and [`personal_requested_at`] are derived. The picker's
/// query never selects these.
macro_rules! review_request_fields {
    () => {
        "createdAt isCrossRepository headRefOid baseRefName timelineItems(last: 5, itemTypes: [REVIEW_REQUESTED_EVENT]){ nodes{ ... on ReviewRequestedEvent { createdAt requestedReviewer{ __typename ... on User { login } ... on Team { slug } } } } } repository{ owner{login} name }"
    };
}

/// The qualifiers (after the `repo:` terms) of the review-requested search,
/// shared by the picker and [`review_requests`]. `review-requested:@me`, not
/// the narrower `user-review-requested:@me` — see the comment in
/// [`pull_request_picker_at`].
const REVIEW_REQUESTED_SEARCH_TERMS: &str = "is:open is:pr review-requested:@me sort:updated-desc";

/// The three-alias search query docs/github-api.md verified: one round trip
/// for all three groups, each a GitHub search (`type: ISSUE`, which is what
/// GitHub's search schema uses for `is:pr` queries too) over
/// `repo:<owner>/<name> is:open is:pr …`. `first: 20` each — generous for a
/// picker list without risking an oversized response; serpiff doesn't
/// paginate this (a reviewer with more than 20 open PRs requested of them,
/// or authored, at once is expected to fall back to the plain PR-number
/// input, aided by `issueCount` — see [`PullRequestPickerLists`]'s own doc).
/// Both aliases carry an explicit `sort:updated-desc` (GitHub's own default
/// is best-match, not update-recency — docs/github-api.md §5). A plain
/// multi-line literal, not `\`-continued — same reasoning as
/// [`PULL_REQUEST_VIEWED_STATE_QUERY`]'s doc.
const PULL_REQUEST_PICKER_QUERY: &str = concat!(
    "
query($rr:String!,$mine:String!,$assigned:String!){
  requested: search(query:$rr, type: ISSUE, first: 20){ issueCount nodes{ ... on PullRequest { ",
    pr_picker_fields!(),
    " } } }
  mine: search(query:$mine, type: ISSUE, first: 20){ issueCount nodes{ ... on PullRequest { ",
    pr_picker_fields!(),
    " } } }
  assigned: search(query:$assigned, type: ISSUE, first: 20){ issueCount nodes{ ... on PullRequest { ",
    pr_picker_fields!(),
    " } } }
}"
);

#[derive(Debug, Deserialize)]
struct RawPrSearchRepoOwner {
    login: String,
}

/// `repository { owner { login } name }` of a search row. Only the review
/// request query selects it (the picker's single-repo query doesn't need it,
/// so its query stays as it was); absent -> `None`.
#[derive(Debug, Deserialize)]
struct RawPrSearchRepository {
    owner: RawPrSearchRepoOwner,
    name: String,
}

#[derive(Debug, Deserialize)]
struct RawPrSearchLabels {
    #[serde(rename = "totalCount", default)]
    total_count: u32,
    /// Elements are nullable in GitHub's schema; a null one is dropped.
    #[serde(default)]
    nodes: Vec<Option<RawPrSearchLabel>>,
}

/// `{ name color }` of a label node.
#[derive(Debug, Deserialize)]
struct RawPrSearchLabel {
    name: String,
    color: String,
}

#[derive(Debug, Deserialize)]
struct RawPrSearchAuthor {
    login: String,
    #[serde(rename = "avatarUrl")]
    avatar_url: String,
}

/// One `search` result node — every field `Option` (not just `author`),
/// even though a query filtered to `is:pr` should only ever match the `...
/// on PullRequest` fragment: if GitHub's search ever returned a non-PR
/// result anyway (a future schema change, or a query typo), the inline
/// fragment simply wouldn't populate these fields for that node rather than
/// erroring — [`assemble_pr_search_nodes`] then drops it (via `number`
/// being `None`) instead of failing the whole response over one
/// off-fragment node.
#[derive(Debug, Deserialize)]
struct RawPrSearchNode {
    number: Option<u64>,
    title: Option<String>,
    #[serde(rename = "isDraft")]
    is_draft: Option<bool>,
    #[serde(rename = "updatedAt")]
    updated_at: Option<String>,
    #[serde(default)]
    author: Option<RawPrSearchAuthor>,
    /// `OPEN` / `CLOSED` / `MERGED`; read together with `merged`.
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    merged: Option<bool>,
    #[serde(rename = "reviewDecision", default)]
    review_decision: Option<String>,
    #[serde(default)]
    labels: Option<RawPrSearchLabels>,
    #[serde(default)]
    repository: Option<RawPrSearchRepository>,
    /// `createdAt`, `isCrossRepository` and `timelineItems`: selected only by
    /// the review-request query ([`review_request_fields!`], docs/design.md
    /// §34 「Dismiss と新規」, §45), not the picker's, so absent -> `None`.
    #[serde(rename = "createdAt", default)]
    created_at: Option<String>,
    #[serde(rename = "isCrossRepository", default)]
    is_cross_repository: Option<bool>,
    #[serde(rename = "timelineItems", default)]
    timeline_items: Option<RawTimelineItems>,
    /// `headRefOid` and `baseRefName`: selected only by the review-request
    /// query (docs/design.md §50), so absent -> `None`.
    #[serde(rename = "headRefOid", default)]
    head_ref_oid: Option<String>,
    #[serde(rename = "baseRefName", default)]
    base_ref_name: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct RawTimelineItems {
    /// Elements are nullable in GitHub's schema; an event of another type
    /// (not requested by `itemTypes`, defensive) is an object without fields.
    #[serde(default)]
    nodes: Vec<Option<RawReviewRequestedEvent>>,
}

#[derive(Debug, Deserialize)]
struct RawReviewRequestedEvent {
    #[serde(rename = "createdAt", default)]
    created_at: Option<String>,
    #[serde(rename = "requestedReviewer", default)]
    requested_reviewer: Option<RawRequestedReviewer>,
}

/// `requestedReviewer`: a union of `User`, `Team`, `Mannequin` (and `Bot`);
/// `login` is populated only for a `User` (a `Team`'s `slug` is selected but
/// not needed: every team counts).
#[derive(Debug, Deserialize)]
struct RawRequestedReviewer {
    #[serde(rename = "__typename", default)]
    typename: String,
    #[serde(default)]
    login: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawPrSearchConnection {
    #[serde(rename = "issueCount")]
    issue_count: u32,
    /// `Vec<Option<_>>`, not `Vec<_>`: GitHub's schema marks both `nodes`
    /// itself and each of its elements nullable (docs/github-api.md §5) — a
    /// node GitHub couldn't resolve to a result (unlike the
    /// off-fragment-but-present case [`RawPrSearchNode`]'s own doc covers)
    /// comes back as a literal `null` entry, and this keeps the rest of the
    /// list rather than failing the whole response over one such element
    /// ([`assemble_pr_search_nodes`] drops it via `.flatten()`).
    /// `#[serde(default)]`: an absent `nodes` key (shouldn't happen in
    /// practice — defensive) becomes an empty list rather than a parse
    /// failure; a `nodes` key present but itself `null` still fails to
    /// deserialize as a sequence (a rarer shape than a null element, and
    /// not attempted here — see this field's own doc).
    #[serde(default)]
    nodes: Vec<Option<RawPrSearchNode>>,
}

#[derive(Debug, Deserialize)]
struct PullRequestPickerData {
    requested: RawPrSearchConnection,
    mine: RawPrSearchConnection,
    assigned: RawPrSearchConnection,
}

/// Turns one `search` connection's raw nodes into [`PullRequestSummary`]s,
/// dropping any node that's `None` (GitHub couldn't resolve it — see
/// [`RawPrSearchConnection::nodes`]'s own doc) or that didn't actually match
/// the `... on PullRequest` fragment (see [`RawPrSearchNode`]'s doc) —
/// `number` is `None` exactly when none of the fragment's fields were
/// populated.
fn assemble_pr_search_nodes(nodes: Vec<Option<RawPrSearchNode>>) -> Vec<PullRequestSummary> {
    nodes
        .into_iter()
        .flatten()
        .filter_map(summarize_pr_search_node)
        .collect()
}

/// One node's [`PullRequestSummary`], `None` when it didn't match the
/// `... on PullRequest` fragment. Shared by the picker and
/// [`review_requests`] (the single place a row is interpreted).
fn summarize_pr_search_node(n: RawPrSearchNode) -> Option<PullRequestSummary> {
    Some(PullRequestSummary {
        number: n.number?,
        title: n.title?,
        draft: n.is_draft.unwrap_or(false),
        updated_at: n.updated_at?,
        author: n.author.map(|a| PullRequestListAuthor {
            login: a.login,
            avatar_url: a.avatar_url,
        }),
        state: match (n.merged, n.state.as_deref()) {
            (Some(true), _) | (_, Some("MERGED")) => PullRequestListState::Merged,
            (_, Some("CLOSED")) => PullRequestListState::Closed,
            _ => PullRequestListState::Open,
        },
        review_decision: match n.review_decision.as_deref() {
            Some("APPROVED") => Some(PullRequestReviewDecision::Approved),
            Some("CHANGES_REQUESTED") => Some(PullRequestReviewDecision::ChangesRequested),
            Some("REVIEW_REQUIRED") => Some(PullRequestReviewDecision::ReviewRequired),
            _ => None,
        },
        labels_total: n.labels.as_ref().map_or(0, |l| l.total_count),
        labels: n
            .labels
            .map(|l| {
                l.nodes
                    .into_iter()
                    .flatten()
                    .map(|l| PullRequestListLabel {
                        name: l.name,
                        color: l.color,
                    })
                    .collect()
            })
            .unwrap_or_default(),
    })
}

/// Turns one raw [`GraphqlResponse`] into [`PullRequestPickerLists`], or a
/// `502` — a `search` query never resolves to "not found" the way a single
/// `pullRequest(number:)` lookup can (an empty result set is just an empty
/// array), so unlike [`parse_pull_request_viewed_state_page`] there's no
/// 404 case here: entirely-null `data` (a rate limit, a whole-document
/// validation failure) is the only failure shape, and it's always `502`.
///
/// The null-`data` check here is deliberately `response.data.is_null()`
/// alone — NOT `response.data.is_null() && !response.errors.is_empty()`,
/// the rule every other `parse_*` function in this module uses. Those five
/// other call sites each read one field GitHub's schema marks *nullable*
/// (`repository`, a mutation's own result object, ...), so a null there
/// doesn't by itself mean anything went wrong; they gate on `!errors.is_empty()`
/// to tell "legitimately null" apart from "a GraphQL-level failure bubbled
/// up". `Query.search` (all three aliases here read it) is `NON_NULL` in GitHub's
/// schema, though — the only way `data` itself ends up null is GraphQL's own
/// null-propagation rule carrying a failed non-null field's `null` up to the
/// nearest nullable ancestor, which for a top-level field IS `data`. So a
/// null `data` here always means the query failed (even in the — untested
/// against the real API — case where `errors` somehow came back empty
/// alongside it), and the stricter check is the correct one for this
/// function specifically, not a divergence to reconcile with the other five.
///
/// Pure (no network), so it's unit-testable directly against a hand-built
/// [`GraphqlResponse`].
fn parse_pull_request_picker_response(
    response: &GraphqlResponse,
) -> Result<PullRequestPickerLists> {
    // GitHub's own error message (a rate limit, a timeout — something the user
    // can act on) wins over the serde message when `errors` came along.
    let data: PullRequestPickerData = parse_data_or_502(response)?;

    Ok(PullRequestPickerLists {
        review_requested: assemble_pr_search_nodes(data.requested.nodes),
        review_requested_total: data.requested.issue_count,
        yours: assemble_pr_search_nodes(data.mine.nodes),
        yours_total: data.mine.issue_count,
        assigned: assemble_pr_search_nodes(data.assigned.nodes),
        assigned_total: data.assigned.issue_count,
    })
}

/// Fetches the three pull-request-picker groups for `owner/repo`: open PRs
/// with a review requested from the token's own user, open PRs authored
/// by them, and open PRs assigned to them (docs/design.md §1
/// "新規セッションフォーム").
pub async fn pull_request_picker(
    token: &str,
    owner: &str,
    repo: &str,
) -> Result<PullRequestPickerLists> {
    pull_request_picker_at(DEFAULT_GRAPHQL_URL, token, owner, repo).await
}

/// Same as [`pull_request_picker`], against `url` instead of the real
/// GitHub GraphQL endpoint — so it can be pointed at a test server.
pub async fn pull_request_picker_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
) -> Result<PullRequestPickerLists> {
    // `review-requested:@me`, not the narrower `user-review-requested:@me`
    // (which excludes a request routed through team membership rather than
    // the user directly) — docs/github-api.md §5: GitHub's own docs say
    // `review-requested` already includes team-mediated requests, which is
    // what a reviewer actually wants to see here. An unrecognized qualifier
    // wouldn't error either; it would just silently degrade to free-text
    // search, so this alias/spelling was checked against GitHub's own docs,
    // not just "it happened to return something" (docs/github-api.md §5).
    let rr = format!("repo:{owner}/{repo} {REVIEW_REQUESTED_SEARCH_TERMS}");
    let mine = format!("repo:{owner}/{repo} is:open is:pr author:@me sort:updated-desc");
    // No exclusion of the other two groups: every assigned PR shows, overlap
    // included (docs/design.md §1 "Assigned", docs/github-api.md §5).
    let assigned = format!("repo:{owner}/{repo} is:open is:pr assignee:@me sort:updated-desc");
    let variables = serde_json::json!({ "rr": rr, "mine": mine, "assigned": assigned });
    let response = graphql_at(url, token, PULL_REQUEST_PICKER_QUERY, variables).await?;
    parse_pull_request_picker_response(&response)
}

// == PR search in the picker (Issue #432) ==================================
//
// docs/design.md §1「PR の検索」, docs/github-api.md §18: the dialog's input is
// a GitHub search string over the selected repository's PRs.

/// The `sort:` the server adds when the user wrote none (GitHub's own default
/// is best-match — docs/github-api.md §5, §18).
const DEFAULT_SEARCH_SORT: &str = "sort:updated-desc";

/// A user's search string after the server fixed its scope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestSearchQuery {
    /// What goes to GitHub's `search(query:)`.
    pub query: String,
    /// The tokens dropped because the server fixes the scope (`repo:` /
    /// `org:` / `user:` / `is:issue` / `type:` / `is:pr`, negated or not), in
    /// their original spelling and order.
    pub ignored: Vec<String>,
}

/// Splits a search string into tokens at whitespace outside double quotes
/// (`label:"good first issue"` is one token; the quotes stay in it). An
/// unterminated quote runs to the end of the string.
fn split_search_tokens(q: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let mut start = None;
    let mut in_quote = false;
    for (i, c) in q.char_indices() {
        match c {
            '"' => {
                in_quote = !in_quote;
                start.get_or_insert(i);
            }
            c if c.is_whitespace() && !in_quote => {
                if let Some(s) = start.take() {
                    tokens.push(&q[s..i]);
                }
            }
            _ => {
                start.get_or_insert(i);
            }
        }
    }
    if let Some(s) = start {
        tokens.push(&q[s..]);
    }
    tokens
}

/// `(key lowercased, value)` of a `key:value` token, with a leading `-`
/// (negation) stripped. `None` for a token without a plain key (no `:`, or a
/// quote before it).
fn search_token_key_value(token: &str) -> Option<(String, &str)> {
    let body = token.strip_prefix('-').unwrap_or(token);
    let (key, value) = body.split_once(':')?;
    if key.is_empty() || key.contains('"') {
        return None;
    }
    Some((key.to_ascii_lowercase(), value))
}

/// Fixes the scope of a user's search string to `owner/repo`'s PRs
/// (docs/design.md §1「範囲はサーバーが固定する」): the tokens of `repo:` /
/// `org:` / `user:` / `type:` and `is:issue` / `is:pr` (negated too, keys and
/// values case-insensitive) go to `ignored`, `repo:<owner>/<name> is:pr`
/// leads, and `sort:updated-desc` ends the query unless a (non-negated)
/// `sort:` token with a value is present. An empty `q` is fine.
pub fn build_pull_request_search_query(owner: &str, repo: &str, q: &str) -> PullRequestSearchQuery {
    let mut ignored = Vec::new();
    let mut kept: Vec<&str> = Vec::new();
    let mut has_sort = false;
    for token in split_search_tokens(q) {
        match search_token_key_value(token) {
            Some((key, value)) => {
                let fixed = matches!(key.as_str(), "repo" | "org" | "user" | "type")
                    || (key == "is"
                        && (value.eq_ignore_ascii_case("issue")
                            || value.eq_ignore_ascii_case("pr")));
                if fixed {
                    ignored.push(token.to_string());
                    continue;
                }
                // A bare `sort:` is searched as text (docs/github-api.md §18),
                // so it does not stand in for the default sort.
                if key == "sort" && !token.starts_with('-') && !value.is_empty() {
                    has_sort = true;
                }
                kept.push(token);
            }
            None => kept.push(token),
        }
    }
    let mut parts = vec![format!("repo:{owner}/{repo}"), "is:pr".to_string()];
    parts.extend(kept.iter().map(|t| t.to_string()));
    if !has_sort {
        parts.push(DEFAULT_SEARCH_SORT.to_string());
    }
    PullRequestSearchQuery {
        query: parts.join(" "),
        ignored,
    }
}

/// One page of [`search_pull_requests`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequestSearchPage {
    pub items: Vec<PullRequestSummary>,
    /// GitHub's `issueCount` (it serves at most the first 1000 results).
    pub total: u32,
    /// The cursor for the next page; `Some` only while `hasNextPage`.
    pub end_cursor: Option<String>,
}

/// One page is 25 rows ("Load more" passes `after`, docs/design.md §1).
const PULL_REQUEST_SEARCH_QUERY: &str = concat!(
    "
query($q:String!,$after:String){
  search(query:$q, type: ISSUE, first: 25, after:$after){ issueCount pageInfo{ hasNextPage endCursor } nodes{ ... on PullRequest { ",
    pr_picker_fields!(),
    " } } }
}"
);

#[derive(Debug, Deserialize)]
struct RawPageInfo {
    #[serde(rename = "hasNextPage", default)]
    has_next_page: bool,
    #[serde(rename = "endCursor", default)]
    end_cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawPrSearchPage {
    #[serde(rename = "issueCount")]
    issue_count: u32,
    #[serde(rename = "pageInfo")]
    page_info: RawPageInfo,
    #[serde(default)]
    nodes: Vec<Option<RawPrSearchNode>>,
}

#[derive(Debug, Deserialize)]
struct PullRequestSearchData {
    search: RawPrSearchPage,
}

/// Deserializes a GraphQL `data` into `T`, or a `502` carrying GitHub's own
/// first error message when there is one — same rule as
/// [`parse_pull_request_picker_response`] (a null `data` always means the
/// query failed).
fn parse_data_or_502<T: serde::de::DeserializeOwned>(response: &GraphqlResponse) -> Result<T> {
    let first_error = || response.errors.first().map(|e| e.message.clone());
    if response.data.is_null() {
        return Err(Error::Github {
            status: 502,
            message: first_error().unwrap_or_else(|| "malformed GraphQL response".to_string()),
        });
    }
    serde_json::from_value(response.data.clone()).map_err(|e| Error::Github {
        status: 502,
        message: first_error().unwrap_or_else(|| format!("malformed GraphQL response: {e}")),
    })
}

fn parse_pull_request_search_response(response: &GraphqlResponse) -> Result<PullRequestSearchPage> {
    let data: PullRequestSearchData = parse_data_or_502(response)?;
    let page = data.search;
    Ok(PullRequestSearchPage {
        items: assemble_pr_search_nodes(page.nodes),
        total: page.issue_count,
        end_cursor: page
            .page_info
            .end_cursor
            .filter(|_| page.page_info.has_next_page),
    })
}

/// One page (25) of GitHub's search for `query` (already scoped by
/// [`build_pull_request_search_query`]); `after` is the previous page's
/// `end_cursor`.
pub async fn search_pull_requests(
    token: &str,
    query: &str,
    after: Option<&str>,
) -> Result<PullRequestSearchPage> {
    search_pull_requests_at(DEFAULT_GRAPHQL_URL, token, query, after).await
}

/// Same as [`search_pull_requests`], against `url`.
pub async fn search_pull_requests_at(
    url: &str,
    token: &str,
    query: &str,
    after: Option<&str>,
) -> Result<PullRequestSearchPage> {
    let variables = serde_json::json!({ "q": query, "after": after });
    let response = graphql_at(url, token, PULL_REQUEST_SEARCH_QUERY, variables).await?;
    parse_pull_request_search_response(&response)
}

/// A repository label as offered by the Label filter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoLabel {
    pub name: String,
    pub color: String,
    #[serde(default)]
    pub description: Option<String>,
}

/// A user as offered by the Author / Assignee filters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RepoUser {
    pub login: String,
    pub name: Option<String>,
    pub avatar_url: String,
}

#[derive(Debug, Deserialize)]
struct RawRepoUser {
    login: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(rename = "avatarUrl")]
    avatar_url: String,
}

/// Which connection of the repository [`repository_users`] reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RepoUserRole {
    Mentionable,
    Assignable,
}

impl RepoUserRole {
    /// The `repository` connection this role reads.
    fn field(self) -> &'static str {
        match self {
            RepoUserRole::Mentionable => "mentionableUsers",
            RepoUserRole::Assignable => "assignableUsers",
        }
    }
}

const REPO_LABELS_QUERY: &str = "
query($owner:String!,$name:String!,$q:String,$exact:String!){
  repository(owner:$owner, name:$name){ labels(query:$q, first: 50){ nodes{ name color description } } exact: label(name:$exact){ name color description } }
}";

fn repo_users_query(role: RepoUserRole) -> String {
    let field = role.field();
    format!(
        "
query($owner:String!,$name:String!,$q:String){{
  repository(owner:$owner, name:$name){{ {field}(query:$q, first: 20){{ nodes{{ login name avatarUrl }} }} }}
}}"
    )
}

/// `data.repository.<field>.nodes` as `Vec<T>` (null nodes dropped); a null
/// `repository` is a 404 (GitHub's first error, else a generic message).
fn parse_repository_nodes<T: serde::de::DeserializeOwned>(
    response: &GraphqlResponse,
    field: &str,
) -> Result<Vec<T>> {
    let first_error = || response.errors.first().map(|e| e.message.clone());
    if response.data.is_null() {
        return Err(Error::Github {
            status: 502,
            message: first_error().unwrap_or_else(|| "malformed GraphQL response".to_string()),
        });
    }
    let Some(repository) = response.data.get("repository").filter(|v| !v.is_null()) else {
        return Err(Error::Github {
            status: 404,
            message: first_error().unwrap_or_else(|| "repository not found".to_string()),
        });
    };
    let nodes = repository
        .get(field)
        .and_then(|c| c.get("nodes"))
        .cloned()
        .unwrap_or(serde_json::Value::Array(Vec::new()));
    let nodes: Vec<Option<T>> = serde_json::from_value(nodes).map_err(|e| Error::Github {
        status: 502,
        message: format!("malformed GraphQL response: {e}"),
    })?;
    Ok(nodes.into_iter().flatten().collect())
}

/// `owner/repo`'s labels matching `query` (at most 50, plus the exact match if
/// GitHub left it out; an empty `query` lists from the start), ranked by
/// [`rank_labels`].
pub async fn repository_labels(
    token: &str,
    owner: &str,
    repo: &str,
    query: &str,
) -> Result<Vec<RepoLabel>> {
    repository_labels_at(DEFAULT_GRAPHQL_URL, token, owner, repo, query).await
}

/// Same as [`repository_labels`], against `url`.
pub async fn repository_labels_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    query: &str,
) -> Result<Vec<RepoLabel>> {
    let variables = serde_json::json!({
        "owner": owner, "name": repo, "q": non_empty(query), "exact": query.trim(),
    });
    let response = graphql_at(url, token, REPO_LABELS_QUERY, variables).await?;
    let labels = parse_repository_nodes(&response, "labels")?;
    let exact = response
        .data
        .get("repository")
        .and_then(|r| r.get("exact"))
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::from_value::<RepoLabel>(v.clone()).ok());
    Ok(rank_labels(labels, exact, query, |l| &l.name))
}

/// Ranks label search results by how well the name matches `query` (§54 Add
/// labels, Issue #1335): exact, then prefix (by name), then substring, then
/// the rest (description-only matches). Case-insensitive, `query` trimmed;
/// outside the prefix tier GitHub's order is kept (stable sort). `exact`
/// (`label(name:)`) is added first if the list lacks a label of that name,
/// since GitHub may leave an exact match out of its 50. A blank `query`
/// returns `labels` as is. Pure.
pub(crate) fn rank_labels<T>(
    mut labels: Vec<T>,
    exact: Option<T>,
    query: &str,
    name: impl Fn(&T) -> &str,
) -> Vec<T> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return labels;
    }
    if let Some(e) = exact {
        let en = name(&e).to_lowercase();
        if !labels.iter().any(|l| name(l).to_lowercase() == en) {
            labels.push(e);
        }
    }
    let stage = |l: &T| {
        let n = name(l).to_lowercase();
        if n == q {
            0
        } else if n.starts_with(&q) {
            1
        } else if n.contains(&q) {
            2
        } else {
            3
        }
    };
    labels.sort_by(|a, b| {
        let (sa, sb) = (stage(a), stage(b));
        sa.cmp(&sb).then_with(|| {
            if sa == 1 {
                name(a).to_lowercase().cmp(&name(b).to_lowercase())
            } else {
                std::cmp::Ordering::Equal
            }
        })
    });
    labels
}

/// `owner/repo`'s mentionable or assignable users matching `query` (at most
/// 20). `assignableUsers` only lists people with permission and finds fewer
/// (docs/github-api.md §18).
pub async fn repository_users(
    token: &str,
    owner: &str,
    repo: &str,
    role: RepoUserRole,
    query: &str,
) -> Result<Vec<RepoUser>> {
    repository_users_at(DEFAULT_GRAPHQL_URL, token, owner, repo, role, query).await
}

/// Same as [`repository_users`], against `url`.
pub async fn repository_users_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    role: RepoUserRole,
    query: &str,
) -> Result<Vec<RepoUser>> {
    let variables = serde_json::json!({ "owner": owner, "name": repo, "q": non_empty(query) });
    let response = graphql_at(url, token, &repo_users_query(role), variables).await?;
    let raw: Vec<RawRepoUser> = parse_repository_nodes(&response, role.field())?;
    Ok(raw
        .into_iter()
        .map(|u| RepoUser {
            login: u.login,
            name: u.name,
            avatar_url: u.avatar_url,
        })
        .collect())
}

/// `None` for an empty string: the `query:` argument is then omitted rather
/// than sent as `""`.
fn non_empty(s: &str) -> Option<&str> {
    Some(s).filter(|s| !s.is_empty())
}

// == Review requests across registered repositories (Issue #497) ==========
//
// docs/design.md §34: every open PR with a review requested from the viewer,
// across all registered repos, for the header chip. The search terms, the row
// fields and the row interpretation are the picker's own (above).

/// How many `repo:` terms one `search` carries (docs/design.md §34).
const REVIEW_REQUEST_REPOS_PER_SEARCH: usize = 10;

/// `first:` of each review-request `search`.
const REVIEW_REQUEST_SEARCH_FIRST: u32 = 50;

/// One review-requested PR, tied to the input repo it belongs to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewRequestRow {
    /// Index into the `repos` slice given to [`review_requests`].
    pub repo_index: usize,
    pub pull_request: PullRequestSummary,
    /// When the review was (last) requested of the viewer, as GitHub's
    /// RFC 3339 string — see [`requested_at`].
    pub requested_at: String,
    /// The newest time the review was requested of the viewer PERSONALLY (a
    /// `User` reviewer with the viewer's login; teams not counted), `None`
    /// when none of the last 5 events is, or the viewer is unknown — see
    /// [`personal_requested_at`] (docs/design.md §45 「対象」).
    pub personal_requested_at: Option<String>,
    /// The PR comes from a fork (`isCrossRepository`, docs/design.md §45);
    /// `true` when GitHub's answer lacks the field.
    pub is_cross_repository: bool,
    /// The PR's head commit (`headRefOid`; `None` when GitHub's answer lacks
    /// it or it is not a sha), what the prefetch of docs/design.md §50 looks
    /// for in the clone.
    pub head_sha: Option<Sha>,
    /// The PR's base branch (`baseRefName`, no `origin/`), fetched together
    /// with the head by the prefetch.
    pub base_ref_name: Option<String>,
}

/// [`review_requests`]' result: rows newest-updated first, and the sum of
/// every `search`'s `issueCount` (greater than `items.len()` when some
/// `search` was cut at `first: 50`, or a row was dropped as unregistered).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewRequests {
    pub items: Vec<ReviewRequestRow>,
    pub total: u32,
    /// Some `search` may have returned fewer rows than it matched: its
    /// `issueCount` differs from the number of rows read from it (cut at
    /// `first: 50`, or a node was null / off-fragment / unregistered). The
    /// rows are then not the whole set, so the marks of PRs missing from
    /// them must not be swept (docs/design.md §34 「記録」の掃除).
    pub truncated: bool,
}

/// `repos` without repeats of the same `owner/name` (case-insensitive, first
/// kept): the same GitHub repo can be registered from two clones, and two
/// copies in different chunks would return the same PR twice.
fn dedup_repos(repos: &[(String, String)]) -> Vec<(String, String)> {
    let mut seen = std::collections::HashSet::new();
    repos
        .iter()
        .filter(|(owner, name)| {
            seen.insert((owner.to_ascii_lowercase(), name.to_ascii_lowercase()))
        })
        .cloned()
        .collect()
}

/// The `search` query strings, one per [`REVIEW_REQUEST_REPOS_PER_SEARCH`]
/// repos (`repo:o/n repo:o/n ... is:open is:pr review-requested:@me ...`).
fn review_request_search_queries(repos: &[(String, String)]) -> Vec<String> {
    repos
        .chunks(REVIEW_REQUEST_REPOS_PER_SEARCH)
        .map(|chunk| {
            let repo_terms: Vec<String> = chunk
                .iter()
                .map(|(owner, name)| format!("repo:{owner}/{name}"))
                .collect();
            format!("{} {REVIEW_REQUESTED_SEARCH_TERMS}", repo_terms.join(" "))
        })
        .collect()
}

/// The GraphQL document with `searches` aliased fields `r0`, `r1`, ... taking
/// variables `$q0`, `$q1`, ...., plus `viewer { login }` (who "me" is, for
/// [`requested_at`]).
fn review_requests_graphql(searches: usize) -> String {
    let vars: Vec<String> = (0..searches).map(|i| format!("$q{i}:String!")).collect();
    let fields: Vec<String> = (0..searches)
        .map(|i| {
            format!(
                "  r{i}: search(query:$q{i}, type: ISSUE, first: {REVIEW_REQUEST_SEARCH_FIRST}){{ issueCount nodes{{ ... on PullRequest {{ {} {} }} }} }}",
                pr_search_fields!(),
                review_request_fields!()
            )
        })
        .collect();
    format!(
        "query({}){{\n  viewer{{ login }}\n{}\n}}",
        vars.join(","),
        fields.join("\n")
    )
}

/// When the review was last requested of `viewer`: the newest `createdAt` of
/// the PR's review-requested events whose reviewer is the viewer (a `User`
/// with the same login, case-insensitively) or a `Team` (not checked for
/// membership — docs/design.md §34 「用語」); the PR's own `created_at` when
/// there is none among the last 5 events. A `null` / other-typed reviewer
/// (`Mannequin`, `Bot`) or an unparsable `createdAt` is not counted.
fn requested_at(viewer: &str, created_at: &str, timeline: Option<&RawTimelineItems>) -> String {
    newest_request(viewer, timeline, true).unwrap_or_else(|| created_at.to_string())
}

/// The newest `createdAt` of the PR's review-requested events whose reviewer
/// is the viewer personally (a `User` with the same login, case-
/// insensitively). Unlike [`requested_at`] a `Team` is not counted, and there
/// is no fallback: `None` when none of the last 5 events is the viewer's, or
/// the viewer is unknown (docs/design.md §45 「対象」).
fn personal_requested_at(viewer: &str, timeline: Option<&RawTimelineItems>) -> Option<String> {
    newest_request(viewer, timeline, false)
}

/// Shared by [`requested_at`] (`teams: true`) and [`personal_requested_at`].
fn newest_request(
    viewer: &str,
    timeline: Option<&RawTimelineItems>,
    teams: bool,
) -> Option<String> {
    use crate::timestamp::parse_rfc3339_nanos;
    timeline
        .into_iter()
        .flat_map(|t| t.nodes.iter().flatten())
        .filter(|event| {
            event
                .requested_reviewer
                .as_ref()
                .is_some_and(|r| match r.typename.as_str() {
                    // An unknown viewer (empty) matches no user.
                    "User" => {
                        !viewer.is_empty()
                            && r.login
                                .as_deref()
                                .is_some_and(|l| l.eq_ignore_ascii_case(viewer))
                    }
                    "Team" => teams,
                    _ => false,
                })
        })
        .filter_map(|event| {
            let at = event.created_at.as_deref()?;
            Some((parse_rfc3339_nanos(at)?, at))
        })
        .max_by_key(|(nanos, _)| *nanos)
        .map(|(_, at)| at.to_string())
}

/// Interprets the aliased response: merges every `r<i>`, maps each row to its
/// repo (case-insensitively on `owner`/`name`; unmatched rows are dropped),
/// sorts newest first. A 502 on null `data` / a malformed shape, like
/// [`parse_pull_request_picker_response`].
fn parse_review_requests_response(
    response: &GraphqlResponse,
    searches: usize,
    repos: &[(String, String)],
) -> Result<ReviewRequests> {
    let github_error = |message: String| Error::Github {
        status: 502,
        message,
    };
    let first_error = || response.errors.first().map(|e| e.message.clone());
    if response.data.is_null() {
        return Err(github_error(
            first_error().unwrap_or_else(|| "malformed GraphQL response".to_string()),
        ));
    }
    let viewer = response
        .data
        .get("viewer")
        .and_then(|v| v.get("login"))
        .and_then(|l| l.as_str())
        .unwrap_or_default()
        .to_string();
    let mut items = Vec::new();
    let mut total: u32 = 0;
    let mut truncated = false;
    for i in 0..searches {
        let value = response.data.get(format!("r{i}")).cloned().ok_or_else(|| {
            github_error(
                first_error().unwrap_or_else(|| format!("malformed GraphQL response: no r{i}")),
            )
        })?;
        let connection: RawPrSearchConnection = serde_json::from_value(value).map_err(|e| {
            github_error(
                first_error().unwrap_or_else(|| format!("malformed GraphQL response: {e}")),
            )
        })?;
        total = total.saturating_add(connection.issue_count);
        let mut rows_read: u32 = 0;
        for mut node in connection.nodes.into_iter().flatten() {
            let Some(repository) = node.repository.as_ref() else {
                continue;
            };
            let Some(repo_index) = repos.iter().position(|(owner, name)| {
                owner.eq_ignore_ascii_case(&repository.owner.login)
                    && name.eq_ignore_ascii_case(&repository.name)
            }) else {
                continue;
            };
            // `createdAt` is non-null in GitHub's schema; a row without it
            // (never expected) is dropped, which also makes the result
            // `truncated` (fewer rows than `issueCount`), so nothing is swept.
            let Some(created_at) = node.created_at.clone() else {
                continue;
            };
            let timeline = node.timeline_items.take();
            // Absent: treated as a fork, the safe side (no slot is handed over).
            let is_cross_repository = node.is_cross_repository.unwrap_or(true);
            let head_sha = node.head_ref_oid.take().and_then(|s| s.parse().ok());
            let base_ref_name = node.base_ref_name.take().filter(|s| !s.is_empty());
            if let Some(pull_request) = summarize_pr_search_node(node) {
                items.push(ReviewRequestRow {
                    repo_index,
                    requested_at: requested_at(&viewer, &created_at, timeline.as_ref()),
                    personal_requested_at: personal_requested_at(&viewer, timeline.as_ref()),
                    is_cross_repository,
                    head_sha,
                    base_ref_name,
                    pull_request,
                });
                rows_read += 1;
            }
        }
        truncated |= rows_read != connection.issue_count;
    }
    // ISO 8601 UTC strings of the same shape sort chronologically as text.
    // Stable sort, so equal timestamps keep their search order.
    items.sort_by(|a, b| b.pull_request.updated_at.cmp(&a.pull_request.updated_at));
    Ok(ReviewRequests {
        items,
        total,
        truncated,
    })
}

/// Open PRs with a review requested from the token's user, in the registered
/// `repos` (`(owner, name)` pairs), as one GraphQL round trip. Empty `repos`
/// returns empty without calling GitHub (docs/design.md §34).
pub async fn review_requests(token: &str, repos: &[(String, String)]) -> Result<ReviewRequests> {
    review_requests_at(DEFAULT_GRAPHQL_URL, token, repos).await
}

/// Same as [`review_requests`], against `url` (a test server).
pub async fn review_requests_at(
    url: &str,
    token: &str,
    repos: &[(String, String)],
) -> Result<ReviewRequests> {
    if repos.is_empty() {
        return Ok(ReviewRequests {
            items: Vec::new(),
            total: 0,
            truncated: false,
        });
    }
    let queries = review_request_search_queries(&dedup_repos(repos));
    let variables: serde_json::Map<String, serde_json::Value> = queries
        .iter()
        .enumerate()
        .map(|(i, q)| (format!("q{i}"), serde_json::Value::String(q.clone())))
        .collect();
    let document = review_requests_graphql(queries.len());
    let response = graphql_at(url, token, &document, variables.into()).await?;
    parse_review_requests_response(&response, queries.len(), repos)
}

// == Git LFS (docs/design.md §2 "画像" LFS section, docs/github-api.md §6) ==
//
// The network leg of resolving an LFS-tracked image `SessionService::image_blob`
// (`crates/core/src/session.rs`) couldn't resolve locally: GitHub's own LFS
// batch API, over plain HTTP with basic auth (NOT the GraphQL/REST APIs the
// rest of this module uses) — verified against a real private repo,
// docs/github-api.md §6. Two round trips: [`lfs_batch_download`] asks for a
// download URL, [`download_lfs_object`] fetches it. `crate::session` (sync)
// never calls either directly — the server's blob route orchestrates both,
// same division of labor as every other GitHub call in this crate.

/// The default host `lfs_batch_download` targets — GitHub's LFS batch API
/// lives at `https://github.com/{owner}/{repo}.git/info/lfs/objects/batch`,
/// NOT under `api.github.com` the way the REST/GraphQL APIs above do
/// (docs/github-api.md §6).
const DEFAULT_LFS_HOST: &str = "https://github.com";

/// Upper bound on the LFS batch API's own JSON response body (review m1): a
/// real response for the single object this crate ever asks about is a few
/// hundred bytes; 64 KiB is generous headroom while still bounding memory
/// use against a server that answers with something far larger than a
/// small JSON document.
const MAX_LFS_BATCH_RESPONSE_BYTES: u64 = 64 * 1024;

/// How long [`download_lfs_object`] waits for the WHOLE download (connect +
/// transfer), as a per-request override of the shared client's own
/// [`GITHUB_REQUEST_TIMEOUT`] (review n7): an LFS object can be several MB
/// (up to `Config::max_image_bytes`), and `GITHUB_REQUEST_TIMEOUT`'s 30s is
/// sized for a small JSON API call, not a file transfer. The BATCH call
/// itself (asking for the download URL) is plenty fast and stays on the
/// shared client's own 30s.
pub(crate) const LFS_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);

/// Cap on an LFS-path non-success response's body, kept only for
/// `Error::Github`'s own `message` field (review M2): `response.text().await`
/// alone (what every OTHER non-success branch in this module still uses —
/// out of scope for this review) has no bound at all, unlike the
/// success-path bodies this module already bounds via
/// [`read_bounded_body`]. An error body doesn't need nearly as much room as
/// [`MAX_GITHUB_ERROR_MESSAGE_LEN`] itself leaves for the truncated
/// message, so 4x that is comfortable headroom without being unbounded.
const MAX_LFS_ERROR_BODY_BYTES: u64 = 4 * MAX_GITHUB_ERROR_MESSAGE_LEN as u64;

/// Reads a non-success LFS response's body for `Error::Github`'s own
/// `message`, bounded to [`MAX_LFS_ERROR_BODY_BYTES`] (review M2) — `""` if
/// the read fails outright OR the body turns out to be over that bound
/// ([`read_bounded_body`]'s own error is never propagated here: a body this
/// function can't safely buffer is no worse than one it can't read at all,
/// and the caller already has the real HTTP status code, which is what
/// actually matters for `Error::Github`).
pub(crate) async fn read_bounded_error_body(response: &mut reqwest::Response) -> String {
    match read_bounded_body(response, MAX_LFS_ERROR_BODY_BYTES, 512).await {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(_) => String::new(),
    }
}

/// One `download` action GitHub's LFS batch API returned for an object —
/// [`lfs_batch_download`]'s success case. `href` is a presigned URL
/// (`github-cloud.githubusercontent.com`, `expires_in` around an hour —
/// docs/github-api.md §6); [`download_lfs_object`] fetches it WITHOUT
/// GitHub's own auth header (a presigned URL carries its own, and GitHub's
/// `Authorization: Bearer` would only confuse the storage backend), honoring
/// `header` if GitHub sent one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LfsDownloadAction {
    pub href: String,
    pub headers: std::collections::HashMap<String, String>,
}

#[derive(Debug, Deserialize)]
struct LfsBatchResponse {
    #[serde(default)]
    objects: Vec<LfsBatchResponseObject>,
}

#[derive(Debug, Deserialize)]
struct LfsBatchResponseObject {
    #[serde(default)]
    actions: Option<LfsBatchActions>,
    #[serde(default)]
    error: Option<LfsBatchError>,
}

#[derive(Debug, Deserialize)]
struct LfsBatchActions {
    download: Option<LfsBatchDownloadAction>,
}

#[derive(Debug, Deserialize)]
struct LfsBatchDownloadAction {
    href: String,
    #[serde(default)]
    header: Option<std::collections::HashMap<String, String>>,
}

/// GitHub's own per-object error shape within a batch response — a missing
/// object is HTTP 200 with THIS, not a top-level HTTP failure
/// (docs/github-api.md §6).
#[derive(Debug, Deserialize)]
struct LfsBatchError {
    #[allow(dead_code)] // parsed for completeness; never read (see `lfs_batch_download_at`'s doc)
    code: u32,
    #[allow(dead_code)]
    message: String,
}

/// Asks GitHub's LFS batch API for a download URL for one object
/// (`oid`/`size`, from `crate::lfs::LfsPointer`) on `owner/repo`.
pub async fn lfs_batch_download(
    token: &str,
    owner: &str,
    repo: &str,
    oid: &str,
    size: u64,
) -> Result<Option<LfsDownloadAction>> {
    lfs_batch_download_at(DEFAULT_LFS_HOST, token, owner, repo, oid, size).await
}

/// Same as [`lfs_batch_download`], against `base_url` instead of the real
/// `https://github.com` — so it can be pointed at a test server.
///
/// `Ok(None)` covers every "this object isn't available this way" shape
/// GitHub's batch API can answer with at HTTP 200 (docs/github-api.md §6):
/// an empty `objects` array, an object with no `actions` at all, no
/// `download` action specifically, or (the common one) a per-object
/// `error` — most often `code: 404` ("Object does not exist on the
/// server"), which this doesn't distinguish further since the caller
/// (`SessionService::image_blob`'s caller) treats every one of these the
/// same way: fall through to [`crate::Error::LfsObjectUnavailable`]. A
/// non-2xx HTTP response (401 with no/bad auth, a transport failure) is
/// instead a hard `Err` — that's serpiff's OWN problem (bad/missing
/// token), not "the object doesn't exist".
pub async fn lfs_batch_download_at(
    base_url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    oid: &str,
    size: u64,
) -> Result<Option<LfsDownloadAction>> {
    let url = format!("{base_url}/{owner}/{repo}.git/info/lfs/objects/batch");
    let body = serde_json::json!({
        "operation": "download",
        "transfers": ["basic"],
        "objects": [{ "oid": oid, "size": size }],
    });
    let mut response = http_client()
        .post(&url)
        // Any username works — GitHub authenticates by the password (the
        // token) alone (docs/github-api.md §6, verified against a real
        // private repo).
        .basic_auth("x", Some(token))
        .header(reqwest::header::ACCEPT, "application/vnd.git-lfs+json")
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/vnd.git-lfs+json",
        )
        .json(&body)
        .send()
        .await
        .map_err(strip_url)?;

    let status = response.status();
    if !status.is_success() {
        let message = read_bounded_error_body(&mut response).await;
        return Err(Error::Github {
            status: status.as_u16(),
            message: bounded_error_message(message),
        });
    }

    // Bounded, not `response.json().await` (review m1): a JSON body for
    // this one-object request is always tiny, so this never buffers more
    // than `MAX_LFS_BATCH_RESPONSE_BYTES` before erroring.
    let body_bytes = read_bounded_body(&mut response, MAX_LFS_BATCH_RESPONSE_BYTES, 4096).await?;
    let parsed: LfsBatchResponse =
        serde_json::from_slice(&body_bytes).map_err(|e| Error::Github {
            status: 502,
            message: format!("malformed LFS batch response: {e}"),
        })?;
    Ok(parse_lfs_batch_response(parsed))
}

/// Reads `response`'s body chunk by chunk, erroring (`Error::Github`,
/// status 502) as soon as the running total — or, when present, the
/// response's own `Content-Length` header, checked up front before any
/// chunk is even read — would exceed `max_bytes` (review m1). Preallocates
/// `capacity_hint` bytes, clamped so a wildly wrong/absurd hint can never
/// itself trigger an allocation panic; the caller decides what a
/// reasonable hint is (the batch response's is a fixed small guess, the
/// object download's is the pointer's own known `size`).
///
/// Shared by [`lfs_batch_download_at`] (bounded to
/// [`MAX_LFS_BATCH_RESPONSE_BYTES`]) and [`download_lfs_object`] (bounded to
/// the LFS pointer's own expected size) — the same "never trust a
/// content-length header alone, and never buffer past the bound even
/// without one" shape either way.
async fn read_bounded_body(
    response: &mut reqwest::Response,
    max_bytes: u64,
    capacity_hint: usize,
) -> Result<Vec<u8>> {
    if let Some(len) = response.content_length()
        && len > max_bytes
    {
        return Err(Error::Github {
            status: 502,
            message: format!(
                "response body exceeded the expected size ({len} > {max_bytes} bytes, per Content-Length)"
            ),
        });
    }

    let mut buf = Vec::with_capacity(capacity_hint.min(max_bytes as usize));
    let mut total: u64 = 0;
    while let Some(chunk) = response.chunk().await.map_err(strip_url)? {
        total += chunk.len() as u64;
        if total > max_bytes {
            return Err(Error::Github {
                status: 502,
                message: format!(
                    "response body exceeded the expected size ({total} > {max_bytes} bytes)"
                ),
            });
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

/// Pure extraction of [`lfs_batch_download_at`]'s `Ok(None)` cases above —
/// pulled out so they're each unit-testable directly against a hand-built
/// [`LfsBatchResponse`] without a network round trip.
fn parse_lfs_batch_response(parsed: LfsBatchResponse) -> Option<LfsDownloadAction> {
    let object = parsed.objects.into_iter().next()?;
    if object.error.is_some() {
        return None;
    }
    let download = object.actions?.download?;
    Some(LfsDownloadAction {
        href: download.href,
        headers: download.header.unwrap_or_default(),
    })
}

/// Fetches an LFS object's bytes from `action.href` — deliberately WITHOUT
/// this crate's own GitHub `Authorization` header (see [`LfsDownloadAction`]'s
/// own doc for why), honoring `action.headers` if GitHub sent any. The
/// caller ([`SessionService::image_blob`]'s caller) verifies the result
/// against the object's own oid/size (`crate::lfs::verify_object`) before
/// trusting or caching it — this function itself does no such check, since
/// it doesn't know the oid.
///
/// Bounded to `expected_size` bytes (review m1, [`read_bounded_body`]) — a
/// server (or a compromised/misbehaving presigned URL) that streams more
/// than the pointer's own declared size errors out instead of this
/// function reading an unbounded body into memory; `expected_size` is also
/// the `Vec` preallocation hint, so a correctly-sized download does exactly
/// one allocation. Uses [`LFS_DOWNLOAD_TIMEOUT`] (review n7), not the
/// shared client's shorter default — an object this size can legitimately
/// take longer than a JSON API call to transfer.
pub async fn download_lfs_object(
    action: &LfsDownloadAction,
    expected_size: u64,
) -> Result<Vec<u8>> {
    let mut request = http_client()
        .get(&action.href)
        .timeout(LFS_DOWNLOAD_TIMEOUT);
    for (name, value) in &action.headers {
        request = request.header(name.as_str(), value.as_str());
    }
    let mut response = request.send().await.map_err(strip_url)?;
    let status = response.status();
    if !status.is_success() {
        let message = read_bounded_error_body(&mut response).await;
        return Err(Error::Github {
            status: status.as_u16(),
            message: bounded_error_message(message),
        });
    }
    let capacity_hint = usize::try_from(expected_size).unwrap_or(0);
    read_bounded_body(&mut response, expected_size, capacity_hint).await
}

// ---------------------------------------------------------------------------
// Merge, close, reopen and delete branch (Issue #433, docs/design.md §16
// "マージと close", docs/github-api.md §12).
// ---------------------------------------------------------------------------

/// A pull request's state on GitHub, as stored in `sessions.pr_state` and
/// sent to the web (`open`/`closed`/`merged`, lowercase).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PrState {
    Open,
    Closed,
    Merged,
}

impl PrState {
    /// The text stored in `sessions.pr_state`.
    pub fn as_str(self) -> &'static str {
        match self {
            PrState::Open => "open",
            PrState::Closed => "closed",
            PrState::Merged => "merged",
        }
    }

    /// Parses the text of `sessions.pr_state`.
    pub fn parse(s: &str) -> Result<PrState> {
        match s {
            "open" => Ok(PrState::Open),
            "closed" => Ok(PrState::Closed),
            "merged" => Ok(PrState::Merged),
            other => Err(Error::InvalidStoreData(format!(
                "unknown pr_state: {other:?}"
            ))),
        }
    }

    /// From the REST pull request's `state` (`open`/`closed`) and `merged`:
    /// a merged PR reports `state: closed` there, so `merged` decides.
    pub fn from_rest(state: &str, merged: bool) -> PrState {
        if merged {
            PrState::Merged
        } else if state == "open" {
            PrState::Open
        } else {
            PrState::Closed
        }
    }

    /// From the GraphQL `PullRequestState` (`OPEN`/`CLOSED`/`MERGED`).
    fn from_graphql(state: &str) -> Option<PrState> {
        match state {
            "OPEN" => Some(PrState::Open),
            "CLOSED" => Some(PrState::Closed),
            "MERGED" => Some(PrState::Merged),
            _ => None,
        }
    }
}

/// A merge method, lowercase on the wire; GitHub's `PullRequestMergeMethod`
/// is the same word in SCREAMING_SNAKE_CASE.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MergeMethod {
    Merge,
    Squash,
    Rebase,
}

impl MergeMethod {
    /// The REST `merge_method` word (same as the lowercase wire form).
    fn rest(self) -> &'static str {
        match self {
            MergeMethod::Merge => "merge",
            MergeMethod::Squash => "squash",
            MergeMethod::Rebase => "rebase",
        }
    }

    fn from_graphql(s: &str) -> Option<MergeMethod> {
        match s {
            "MERGE" => Some(MergeMethod::Merge),
            "SQUASH" => Some(MergeMethod::Squash),
            "REBASE" => Some(MergeMethod::Rebase),
            _ => None,
        }
    }
}

/// The default commit title and body of one merge method
/// (`viewerMergeHeadlineText` / `viewerMergeBodyText`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
pub struct MergeMessage {
    pub title: String,
    pub body: String,
}

/// The head ref of a pull request (`headRef`): `None` once the branch is
/// deleted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeadRef {
    /// The `Ref` node id `deleteRef` takes.
    pub id: String,
    pub name: String,
}

/// Everything `GET /api/sessions/{id}/merge` reads from GitHub in one query
/// (docs/design.md §16 "読み取り"). The strings `mergeable`,
/// `merge_state_status`, `review_decision` and `checks_state` stay GitHub's
/// own enum values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeState {
    /// The pull request's GraphQL node id (the mutations take it).
    pub node_id: String,
    pub state: PrState,
    pub is_draft: bool,
    pub mergeable: Option<String>,
    pub merge_state_status: Option<String>,
    pub review_decision: Option<String>,
    pub checks_state: Option<String>,
    /// GitHub's current head (`headRefOid`).
    pub head_sha: Sha,
    pub head_ref: Option<HeadRef>,
    pub merge_commit_sha: Option<String>,
    pub viewer_can_close: bool,
    /// `viewerCanUpdate`: whether the viewer may change the pull request (the
    /// draft ⇄ ready switch, docs/github-api.md §24).
    pub viewer_can_update: bool,
    /// The base branch's name (`baseRefName`).
    pub base_ref_name: String,
    pub viewer_can_reopen: bool,
    pub viewer_can_delete_head_ref: bool,
    pub merge_queue: bool,
    pub merge_message: MergeMessage,
    pub squash_message: MergeMessage,
    pub merge_commit_allowed: bool,
    pub squash_merge_allowed: bool,
    pub rebase_merge_allowed: bool,
    pub viewer_default_method: Option<MergeMethod>,
    pub delete_branch_on_merge: bool,
    pub viewer_permission: Option<String>,
    /// The `allowedMergeMethods` of each `PULL_REQUEST` rule that applies to
    /// the base ref (docs/design.md §16 "許可された方式"). A method has to be in
    /// every one of them. Empty when there is no such rule.
    pub rule_allowed_methods: Vec<Vec<MergeMethod>>,
    /// Whether the base ref requires linear history (a ruleset's
    /// `REQUIRED_LINEAR_HISTORY` or branch protection's `requiresLinearHistory`).
    pub requires_linear_history: bool,
    /// The stacked-PR stack this pull request is in (docs/design.md §16 "stack
    /// の PR と非同期のマージ"); `None` when it is in none.
    pub stack: Option<StackInfo>,
}

/// A pull request's place in a GitHub stack, with the open pull requests
/// below it (which merging it also merges).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StackInfo {
    /// The stack's own number (`PullRequestStack.number`), not the pull
    /// request's.
    pub number: u64,
    pub position: u32,
    pub size: u32,
    /// The open pull requests lower in the stack, the one right below first.
    pub below: Vec<StackBelow>,
}

/// One open pull request below this one in its stack.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StackBelow {
    pub number: u64,
    pub title: String,
    pub is_draft: bool,
    pub head_sha: String,
}

impl MergeState {
    /// The allowed merge methods, in GitHub's order (merge commit, squash,
    /// rebase): the repository's `*Allowed` ones, minus those a base-ref rule
    /// forbids (docs/design.md §16 "許可された方式").
    pub fn methods(&self) -> Vec<MergeMethod> {
        let mut methods = Vec::new();
        if self.merge_commit_allowed {
            methods.push(MergeMethod::Merge);
        }
        if self.squash_merge_allowed {
            methods.push(MergeMethod::Squash);
        }
        if self.rebase_merge_allowed {
            methods.push(MergeMethod::Rebase);
        }
        methods.retain(|m| {
            self.rule_allowed_methods.iter().all(|r| r.contains(m))
                && !(self.requires_linear_history && *m == MergeMethod::Merge)
        });
        methods
    }

    /// See [`default_merge_method`].
    pub fn default_method(&self) -> Option<MergeMethod> {
        default_merge_method(&self.methods(), self.viewer_default_method)
    }

    /// Whether the viewer may merge: `viewerPermission` WRITE, MAINTAIN or
    /// ADMIN.
    pub fn can_merge(&self) -> bool {
        matches!(
            self.viewer_permission.as_deref(),
            Some("WRITE" | "MAINTAIN" | "ADMIN")
        )
    }
}

/// The default merge method: the viewer's `viewerDefaultMergeMethod` if the
/// repository allows it, else the first allowed one in the order merge,
/// squash, rebase (docs/design.md §16 "方式の既定"). `None` when no method is
/// allowed.
pub fn default_merge_method(
    allowed: &[MergeMethod],
    viewer_default: Option<MergeMethod>,
) -> Option<MergeMethod> {
    if let Some(m) = viewer_default
        && allowed.contains(&m)
    {
        return Some(m);
    }
    [MergeMethod::Merge, MergeMethod::Squash, MergeMethod::Rebase]
        .into_iter()
        .find(|m| allowed.contains(m))
}

/// The merge-box query. `statusCheckRollup` is read from the last commit;
/// the two message pairs are aliases of the same field with different
/// `mergeType`s (REBASE has no message, so it is not asked).
const MERGE_STATE_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed viewerDefaultMergeMethod
    deleteBranchOnMerge viewerPermission
    pullRequest(number:$number){
      id state isDraft mergeable mergeStateStatus reviewDecision headRefOid baseRefName
      headRef { id name }
      commits(last:1){ nodes { commit { statusCheckRollup { state } } } }
      mergeCommit { oid }
      baseRef {
        rules(first:100){ nodes { type parameters { ... on PullRequestParameters { allowedMergeMethods } } } }
        refUpdateRule { requiresLinearHistory }
      }
      stack { number size entries(first:50) { nodes { position pullRequest { number title state isDraft headRefOid } } } }
      stackEntry { position }
      viewerCanClose viewerCanUpdate viewerCanReopen viewerCanDeleteHeadRef isMergeQueueEnabled
      mergeHeadline: viewerMergeHeadlineText(mergeType: MERGE)
      mergeBody: viewerMergeBodyText(mergeType: MERGE)
      squashHeadline: viewerMergeHeadlineText(mergeType: SQUASH)
      squashBody: viewerMergeBodyText(mergeType: SQUASH)
    }
  }
}";

fn str_field(v: &serde_json::Value, key: &str) -> Option<String> {
    v.get(key).and_then(|x| x.as_str()).map(str::to_string)
}

fn bool_field(v: &serde_json::Value, key: &str) -> bool {
    v.get(key).and_then(|x| x.as_bool()).unwrap_or(false)
}

fn malformed(what: &str) -> Error {
    Error::Github {
        status: 502,
        message: format!("malformed GraphQL response: {what}"),
    }
}

/// A REST response that is not the shape GitHub documents: `502`.
fn malformed_rest(what: &str) -> Error {
    Error::Github {
        status: 502,
        message: format!("malformed GitHub response: {what}"),
    }
}

/// Turns the response of [`MERGE_STATE_QUERY`] into a [`MergeState`], or the
/// right [`Error::Github`]: a null `pullRequest` is `404`, entirely-null
/// `data` or a missing field is `502` (same rules as
/// [`parse_review_state_response`]).
fn parse_merge_state_response(response: &GraphqlResponse) -> Result<MergeState> {
    if response.data.is_null() && !response.errors.is_empty() {
        return Err(Error::Github {
            status: 502,
            message: response.errors[0].message.clone(),
        });
    }
    let repo = response
        .data
        .get("repository")
        .filter(|v| !v.is_null())
        .ok_or_else(|| Error::Github {
            status: 404,
            message: response
                .errors
                .first()
                .map(|e| e.message.clone())
                .unwrap_or_else(|| "repository not found".to_string()),
        })?;
    let pr = repo
        .get("pullRequest")
        .filter(|v| !v.is_null())
        .ok_or_else(|| Error::Github {
            status: 404,
            message: response
                .errors
                .first()
                .map(|e| e.message.clone())
                .unwrap_or_else(|| "pull request not found".to_string()),
        })?;

    let node_id = str_field(pr, "id").ok_or_else(|| malformed("missing pullRequest.id"))?;
    let state = str_field(pr, "state")
        .as_deref()
        .and_then(PrState::from_graphql)
        .ok_or_else(|| malformed("missing or unknown pullRequest.state"))?;
    let head_sha = str_field(pr, "headRefOid")
        .ok_or_else(|| malformed("missing pullRequest.headRefOid"))?
        .parse()
        .map_err(|_| malformed("pullRequest.headRefOid is not a sha"))?;
    let head_ref = pr.get("headRef").filter(|v| !v.is_null()).and_then(|r| {
        Some(HeadRef {
            id: str_field(r, "id")?,
            name: str_field(r, "name")?,
        })
    });
    let checks_state = pr
        .pointer("/commits/nodes/0/commit/statusCheckRollup/state")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let merge_commit_sha = pr
        .get("mergeCommit")
        .filter(|v| !v.is_null())
        .and_then(|c| str_field(c, "oid"));
    let message = |title: &str, body: &str| MergeMessage {
        title: str_field(pr, title).unwrap_or_default(),
        body: str_field(pr, body).unwrap_or_default(),
    };

    // `baseRef`, `rules` and `refUpdateRule` are each null or empty when
    // there is nothing to read (deleted base, no protection; a private repo
    // on a free plan returns empty `rules.nodes`, docs/github-api.md §12);
    // that narrows nothing. Unknown method names are ignored.
    let base_ref = pr.get("baseRef").filter(|v| !v.is_null());
    let rule_nodes = base_ref
        .and_then(|b| b.pointer("/rules/nodes"))
        .and_then(|n| n.as_array())
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut rule_allowed_methods = Vec::new();
    let mut requires_linear_history = base_ref
        .and_then(|b| b.pointer("/refUpdateRule/requiresLinearHistory"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    for rule in rule_nodes {
        match rule.get("type").and_then(|t| t.as_str()) {
            Some("REQUIRED_LINEAR_HISTORY") => requires_linear_history = true,
            Some("PULL_REQUEST") => {
                if let Some(list) = rule
                    .pointer("/parameters/allowedMergeMethods")
                    .and_then(|v| v.as_array())
                {
                    rule_allowed_methods.push(
                        list.iter()
                            .filter_map(|m| m.as_str().and_then(MergeMethod::from_graphql))
                            .collect(),
                    );
                }
            }
            _ => {}
        }
    }

    let stack = parse_stack(pr);

    Ok(MergeState {
        node_id,
        state,
        is_draft: bool_field(pr, "isDraft"),
        mergeable: str_field(pr, "mergeable"),
        merge_state_status: str_field(pr, "mergeStateStatus"),
        review_decision: str_field(pr, "reviewDecision"),
        checks_state,
        head_sha,
        head_ref,
        merge_commit_sha,
        viewer_can_close: bool_field(pr, "viewerCanClose"),
        viewer_can_update: bool_field(pr, "viewerCanUpdate"),
        base_ref_name: str_field(pr, "baseRefName").unwrap_or_default(),
        viewer_can_reopen: bool_field(pr, "viewerCanReopen"),
        viewer_can_delete_head_ref: bool_field(pr, "viewerCanDeleteHeadRef"),
        merge_queue: bool_field(pr, "isMergeQueueEnabled"),
        merge_message: message("mergeHeadline", "mergeBody"),
        squash_message: message("squashHeadline", "squashBody"),
        merge_commit_allowed: bool_field(repo, "mergeCommitAllowed"),
        squash_merge_allowed: bool_field(repo, "squashMergeAllowed"),
        rebase_merge_allowed: bool_field(repo, "rebaseMergeAllowed"),
        viewer_default_method: str_field(repo, "viewerDefaultMergeMethod")
            .as_deref()
            .and_then(MergeMethod::from_graphql),
        delete_branch_on_merge: bool_field(repo, "deleteBranchOnMerge"),
        viewer_permission: str_field(repo, "viewerPermission"),
        rule_allowed_methods,
        requires_linear_history,
        stack,
    })
}

/// Reads `stack` / `stackEntry` of the merge-box pull request. `None` when
/// either is null (not in a stack) or the position is missing. `below` is the
/// entries lower than this one that are still open, nearest first; an entry
/// without a readable pull request is left out.
fn parse_stack(pr: &serde_json::Value) -> Option<StackInfo> {
    let stack = pr.get("stack").filter(|v| !v.is_null())?;
    let position = pr
        .pointer("/stackEntry/position")
        .and_then(|v| v.as_u64())? as u32;
    let size = stack.get("size").and_then(|v| v.as_u64())? as u32;
    let number = stack.get("number").and_then(|v| v.as_u64())?;
    let mut below: Vec<(u64, StackBelow)> = stack
        .pointer("/entries/nodes")
        .and_then(|n| n.as_array())
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter_map(|entry| {
            let at = entry.get("position").and_then(|v| v.as_u64())?;
            let p = entry.get("pullRequest").filter(|v| !v.is_null())?;
            if at >= u64::from(position) || str_field(p, "state").as_deref() != Some("OPEN") {
                return None;
            }
            Some((
                at,
                StackBelow {
                    number: p.get("number").and_then(|v| v.as_u64())?,
                    title: str_field(p, "title").unwrap_or_default(),
                    is_draft: bool_field(p, "isDraft"),
                    head_sha: str_field(p, "headRefOid").unwrap_or_default(),
                },
            ))
        })
        .collect();
    below.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
    Some(StackInfo {
        number,
        position,
        size,
        below: below.into_iter().map(|(_, b)| b).collect(),
    })
}

/// Reads the merge box of PR `number` of `owner/repo` (docs/design.md §16
/// "読み取り").
pub async fn merge_state(token: &str, owner: &str, repo: &str, number: u64) -> Result<MergeState> {
    merge_state_at(DEFAULT_GRAPHQL_URL, token, owner, repo, number).await
}

/// Same as [`merge_state`], against `url` instead of the real GitHub GraphQL
/// endpoint — so it can be pointed at a test server.
pub async fn merge_state_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<MergeState> {
    let variables = serde_json::json!({ "owner": owner, "name": repo, "number": number });
    let response = graphql_at(url, token, MERGE_STATE_QUERY, variables).await?;
    parse_merge_state_response(&response)
}

const CLOSE_PULL_REQUEST_MUTATION: &str = "
mutation($input: ClosePullRequestInput!){ closePullRequest(input:$input){ pullRequest { id state } } }";
const REOPEN_PULL_REQUEST_MUTATION: &str = "
mutation($input: ReopenPullRequestInput!){ reopenPullRequest(input:$input){ pullRequest { id state } } }";
const READY_FOR_REVIEW_MUTATION: &str = "
mutation($input: MarkPullRequestReadyForReviewInput!){ markPullRequestReadyForReview(input:$input){ pullRequest { id isDraft } } }";
const CONVERT_TO_DRAFT_MUTATION: &str = "
mutation($input: ConvertPullRequestToDraftInput!){ convertPullRequestToDraft(input:$input){ pullRequest { id isDraft } } }";
const DELETE_REF_MUTATION: &str = "
mutation($input: DeleteRefInput!){ deleteRef(input:$input){ clientMutationId } }";

/// What a successful merge-family mutation reports about the pull request
/// (`pullRequest.state`); for a merge, the caller puts the merge commit in from
/// the asynchronous merge's result. `state` is `None` for `deleteRef` (whose
/// node carries nothing) and for an enqueued merge.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct MutationOutcome {
    pub state: Option<PrState>,
    pub merge_commit_sha: Option<String>,
}

/// Decides a merge-family mutation by its `data` node (docs/design.md §16
/// "レビュー送信": the node decides, not `errors`): a non-null
/// `data.<field>` is success; otherwise the first error becomes
/// `Error::Github { 422, message }` verbatim, and no error at all is `502`.
fn parse_merge_mutation_response(
    response: &GraphqlResponse,
    field: &str,
) -> Result<MutationOutcome> {
    if let Some(node) = response.data.get(field).filter(|v| !v.is_null()) {
        if let Some(first) = response.errors.first() {
            tracing::warn!(
                field,
                message = %first.message,
                "GitHub returned the result together with an error; treating it as done"
            );
        }
        let pr = node.get("pullRequest").filter(|v| !v.is_null());
        return Ok(MutationOutcome {
            state: pr
                .and_then(|p| str_field(p, "state"))
                .as_deref()
                .and_then(PrState::from_graphql),
            merge_commit_sha: pr
                .and_then(|p| p.get("mergeCommit"))
                .filter(|v| !v.is_null())
                .and_then(|c| str_field(c, "oid")),
        });
    }
    match response.errors.first() {
        Some(first) => Err(Error::Github {
            status: 422,
            message: first.message.clone(),
        }),
        None => Err(malformed(&format!("missing {field}"))),
    }
}

/// How long [`merge_pull_request_async_at`] waits for GitHub to finish a
/// merge it accepted (docs/design.md §16 "stack の PR と非同期のマージ"): it
/// reads the result every `interval` until it is no longer pending, and gives
/// up after `timeout`. Tests shorten both.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MergeWait {
    pub interval: std::time::Duration,
    pub timeout: std::time::Duration,
}

impl Default for MergeWait {
    fn default() -> Self {
        MergeWait {
            interval: std::time::Duration::from_secs(1),
            timeout: std::time::Duration::from_secs(30),
        }
    }
}

/// How an asynchronous merge ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MergeAsyncOutcome {
    /// Merged now, or already merged; `sha` is the merge commit.
    Merged { sha: Option<String> },
    /// GitHub refused or could not do the merge (`details.message`, verbatim).
    Failed { message: String },
    /// Another asynchronous merge of this pull request is already running.
    AlreadyInProgress,
    /// Put into a merge queue instead of merged (not expected with
    /// `direct_merge`).
    Enqueued,
    /// Still pending when the wait ran out.
    TimedOut,
}

/// One answer of the asynchronous merge API (`status` of the body).
#[derive(Debug, Clone, PartialEq, Eq)]
enum MergeAsyncStatus {
    Pending { uuid: Option<String> },
    Merged { sha: Option<String> },
    Failed { message: String },
    Enqueued,
}

/// Reads the body `{ "status": ..., "details": { "message", "uuid"?, "sha"? } }`
/// of the asynchronous merge API; `None` when it has no known `status` (a
/// plain `{ "message": ... }` error body).
fn parse_merge_async_body(body: &str) -> Option<MergeAsyncStatus> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    let details = v.get("details");
    let detail = |key: &str| details.and_then(|d| str_field(d, key));
    match v.get("status")?.as_str()? {
        "pending" => Some(MergeAsyncStatus::Pending {
            uuid: detail("uuid"),
        }),
        "merged" => Some(MergeAsyncStatus::Merged { sha: detail("sha") }),
        "failed" => Some(MergeAsyncStatus::Failed {
            message: detail("message").unwrap_or_default(),
        }),
        "enqueued" => Some(MergeAsyncStatus::Enqueued),
        _ => None,
    }
}

/// Turns the HTTP status and body of the `PUT` or a result `GET` into a
/// [`MergeAsyncStatus`], or the REST error. 400 and 409 carry the same body
/// shape as a success (`failed` / `pending`, docs/github-api.md §17), so they
/// are read, not thrown; every other non-2xx is an [`Error::Github`] like any
/// other REST call. The `bool` is whether the status was 409 (the `PUT` found
/// another merge running).
fn interpret_merge_async(status: u16, body: &str) -> Result<(MergeAsyncStatus, bool)> {
    if matches!(status, 200 | 202 | 400 | 409)
        && let Some(parsed) = parse_merge_async_body(body)
    {
        return Ok((parsed, status == 409));
    }
    if (200..300).contains(&status) {
        return Err(malformed_rest(
            "merge-async response without a known status",
        ));
    }
    Err(Error::Github {
        status,
        message: bounded_error_message(github_error_message(body)),
    })
}

/// The `PUT merge-async` body: `sha` and `merge_action: direct_merge` always
/// (docs/design.md §16 "書き込み"). Rebase sends no title or message; for the
/// other methods the title is sent, and the message when given (an empty one is
/// sent as empty, so a body the reader cleared stays cleared).
fn build_merge_async_body(
    method: MergeMethod,
    expected_head: &Sha,
    title: Option<&str>,
    body: Option<&str>,
) -> serde_json::Value {
    let mut input = serde_json::json!({
        "merge_method": method.rest(),
        "merge_action": "direct_merge",
        "sha": expected_head.to_string(),
    });
    if method != MergeMethod::Rebase {
        if let Some(title) = title {
            input["commit_title"] = title.into();
        }
        if let Some(body) = body {
            input["commit_message"] = body.into();
        }
    }
    input
}

/// Merges PR `number` of `owner/repo` through GitHub's asynchronous merge API
/// and waits for the result (docs/design.md §16 "stack の PR と非同期のマージ").
/// GitHub refuses (`failed`) if its head is not `expected_head`.
#[allow(clippy::too_many_arguments)]
pub async fn merge_pull_request_async(
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    method: MergeMethod,
    expected_head: &Sha,
    title: Option<&str>,
    body: Option<&str>,
) -> Result<MergeAsyncOutcome> {
    merge_pull_request_async_at(
        DEFAULT_API_BASE,
        token,
        owner,
        repo,
        number,
        method,
        expected_head,
        title,
        body,
        MergeWait::default(),
    )
    .await
}

/// Same as [`merge_pull_request_async`], against `base_url` (no trailing
/// slash) and with the given `wait`.
#[allow(clippy::too_many_arguments)]
pub async fn merge_pull_request_async_at(
    base_url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    method: MergeMethod,
    expected_head: &Sha,
    title: Option<&str>,
    body: Option<&str>,
    wait: MergeWait,
) -> Result<MergeAsyncOutcome> {
    let url = format!("{base_url}/repos/{owner}/{repo}/pulls/{number}/merge-async");
    let response = http_client()
        .put(&url)
        .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header(reqwest::header::USER_AGENT, "serpiff")
        .json(&build_merge_async_body(method, expected_head, title, body))
        .send()
        .await?;
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    let text = response.text().await.unwrap_or_default();
    rest_state::note_response(base_url, status, &headers, &text);
    let (first, conflict) = interpret_merge_async(status, &text)?;
    let uuid = match first {
        MergeAsyncStatus::Pending { .. } if conflict => {
            return Ok(MergeAsyncOutcome::AlreadyInProgress);
        }
        // Accepted but nothing to look the result up by: all that can be said
        // is that it has not finished.
        MergeAsyncStatus::Pending { uuid: None } => return Ok(MergeAsyncOutcome::TimedOut),
        MergeAsyncStatus::Pending { uuid: Some(uuid) } => uuid,
        done => return Ok(done_outcome(done)),
    };

    // A `GET` that cannot be sent, a 5xx or a 404 only means the result cannot
    // be read right now (the merge may well be going on), so it counts as still
    // pending; the deadline ends the wait either way.
    let deadline = tokio::time::Instant::now() + wait.timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        tokio::time::sleep(wait.interval.min(remaining)).await;
        let fetch = async {
            let response = http_client()
                .get(format!("{url}/{uuid}"))
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
                .header(reqwest::header::ACCEPT, "application/vnd.github+json")
                .header("X-GitHub-Api-Version", "2022-11-28")
                .header(reqwest::header::USER_AGENT, "serpiff")
                .send()
                .await?;
            let status = response.status().as_u16();
            let headers = response.headers().clone();
            let text = response.text().await.unwrap_or_default();
            rest_state::note_response(base_url, status, &headers, &text);
            Ok::<_, reqwest::Error>((status, text))
        };
        let (status, text) = match tokio::time::timeout_at(deadline, fetch).await {
            Err(_) => break,
            Ok(Err(e)) => {
                tracing::debug!(error = %e, "merge-async: reading the result failed; still waiting");
                continue;
            }
            Ok(Ok(answer)) => answer,
        };
        if status >= 500 || status == 404 {
            tracing::debug!(
                status,
                "merge-async: the result is not readable yet; still waiting"
            );
            continue;
        }
        match interpret_merge_async(status, &text)?.0 {
            MergeAsyncStatus::Pending { .. } => {}
            done => return Ok(done_outcome(done)),
        }
    }
    Ok(MergeAsyncOutcome::TimedOut)
}

/// The outcome of a status that is not `pending` (the callers have already
/// taken `pending` out; it maps to `TimedOut` only to stay total). A `failed`
/// without a message gets a generic one.
fn done_outcome(status: MergeAsyncStatus) -> MergeAsyncOutcome {
    match status {
        MergeAsyncStatus::Merged { sha } => MergeAsyncOutcome::Merged { sha },
        MergeAsyncStatus::Failed { message } => MergeAsyncOutcome::Failed {
            message: if message.trim().is_empty() {
                "GitHub could not merge this pull request.".to_string()
            } else {
                message
            },
        },
        MergeAsyncStatus::Enqueued => MergeAsyncOutcome::Enqueued,
        MergeAsyncStatus::Pending { .. } => MergeAsyncOutcome::TimedOut,
    }
}

/// Closes the pull request `pr_node_id`.
pub async fn close_pull_request(token: &str, pr_node_id: &str) -> Result<MutationOutcome> {
    close_pull_request_at(DEFAULT_GRAPHQL_URL, token, pr_node_id).await
}

/// Same as [`close_pull_request`], against `url`.
pub async fn close_pull_request_at(
    url: &str,
    token: &str,
    pr_node_id: &str,
) -> Result<MutationOutcome> {
    let variables = serde_json::json!({ "input": { "pullRequestId": pr_node_id } });
    let response = graphql_at(url, token, CLOSE_PULL_REQUEST_MUTATION, variables).await?;
    parse_merge_mutation_response(&response, "closePullRequest")
}

/// Reopens the pull request `pr_node_id`.
pub async fn reopen_pull_request(token: &str, pr_node_id: &str) -> Result<MutationOutcome> {
    reopen_pull_request_at(DEFAULT_GRAPHQL_URL, token, pr_node_id).await
}

/// Same as [`reopen_pull_request`], against `url`.
pub async fn reopen_pull_request_at(
    url: &str,
    token: &str,
    pr_node_id: &str,
) -> Result<MutationOutcome> {
    let variables = serde_json::json!({ "input": { "pullRequestId": pr_node_id } });
    let response = graphql_at(url, token, REOPEN_PULL_REQUEST_MUTATION, variables).await?;
    parse_merge_mutation_response(&response, "reopenPullRequest")
}

/// Marks the pull request `pr_node_id` ready for review.
pub async fn mark_pull_request_ready(token: &str, pr_node_id: &str) -> Result<MutationOutcome> {
    mark_pull_request_ready_at(DEFAULT_GRAPHQL_URL, token, pr_node_id).await
}

/// Same as [`mark_pull_request_ready`], against `url`.
pub async fn mark_pull_request_ready_at(
    url: &str,
    token: &str,
    pr_node_id: &str,
) -> Result<MutationOutcome> {
    let variables = serde_json::json!({ "input": { "pullRequestId": pr_node_id } });
    let response = graphql_at(url, token, READY_FOR_REVIEW_MUTATION, variables).await?;
    parse_draft_switch_response(&response, "markPullRequestReadyForReview")
}

/// Converts the pull request `pr_node_id` to a draft.
pub async fn convert_pull_request_to_draft(
    token: &str,
    pr_node_id: &str,
) -> Result<MutationOutcome> {
    convert_pull_request_to_draft_at(DEFAULT_GRAPHQL_URL, token, pr_node_id).await
}

/// Same as [`convert_pull_request_to_draft`], against `url`.
pub async fn convert_pull_request_to_draft_at(
    url: &str,
    token: &str,
    pr_node_id: &str,
) -> Result<MutationOutcome> {
    let variables = serde_json::json!({ "input": { "pullRequestId": pr_node_id } });
    let response = graphql_at(url, token, CONVERT_TO_DRAFT_MUTATION, variables).await?;
    parse_draft_switch_response(&response, "convertPullRequestToDraft")
}

/// [`parse_merge_mutation_response`] for the draft switch, which reports
/// nothing the caller needs (the merge box is read again). A null node
/// without errors is a pull request that is already a draft (docs/github-api.md
/// §24) and counts as done; a first error is 422 as for `close`.
fn parse_draft_switch_response(response: &GraphqlResponse, field: &str) -> Result<MutationOutcome> {
    if response.errors.is_empty() && response.data.get(field).is_some_and(|v| v.is_null()) {
        return Ok(MutationOutcome::default());
    }
    parse_merge_mutation_response(response, field).map(|_| MutationOutcome::default())
}

/// Deletes the ref `ref_node_id` (a pull request's `headRef.id`). Success is
/// `{ clientMutationId: null }` — a non-null node (docs/github-api.md §12).
pub async fn delete_ref(token: &str, ref_node_id: &str) -> Result<MutationOutcome> {
    delete_ref_at(DEFAULT_GRAPHQL_URL, token, ref_node_id).await
}

/// Same as [`delete_ref`], against `url`.
pub async fn delete_ref_at(url: &str, token: &str, ref_node_id: &str) -> Result<MutationOutcome> {
    let variables = serde_json::json!({ "input": { "refId": ref_node_id } });
    let response = graphql_at(url, token, DELETE_REF_MUTATION, variables).await?;
    parse_merge_mutation_response(&response, "deleteRef")
}

// Reviewers: the list, the candidates, review requests and their removal
// (Issue #840, docs/design.md §43, docs/github-api.md §16).

/// What kind of reviewer a row is (docs/design.md §43 "サーバー（API）").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewerKind {
    User,
    Team,
    Bot,
    /// A requested Team the viewer cannot see (`requestedReviewer: null`).
    HiddenTeam,
}

/// A reviewer's state. The declaration order is the display order (§43 "行").
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewerState {
    Awaiting,
    ChangesRequested,
    Approved,
    Commented,
}

/// One row of the Reviewers list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Reviewer {
    pub kind: ReviewerKind,
    /// A Team's is `org/slug`; a hidden Team's is empty (an enterprise
    /// team's is its `org/slug`, with the kind still `hidden_team`).
    pub login: String,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
    pub state: ReviewerState,
    pub as_code_owner: bool,
    pub is_viewer: bool,
}

/// The Reviewers list of a pull request as GitHub reports it right now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Reviewers {
    /// The pull request's GraphQL node id, for `requestReviewsByLogin`.
    #[serde(skip)]
    pub pr_node_id: String,
    pub reviewers: Vec<Reviewer>,
    pub viewer_can_request: bool,
    pub author_login: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct RawActor {
    #[serde(rename = "__typename", default)]
    typename: String,
    login: Option<String>,
    name: Option<String>,
    #[serde(rename = "avatarUrl")]
    avatar_url: Option<String>,
    #[serde(rename = "combinedSlug")]
    combined_slug: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct RawRequest {
    #[serde(rename = "asCodeOwner", default)]
    as_code_owner: bool,
    #[serde(rename = "requestedReviewer")]
    requested_reviewer: Option<RawActor>,
}

#[derive(Debug, Default, Deserialize)]
struct RawReview {
    state: Option<String>,
    author: Option<RawActor>,
}

#[derive(Debug, Deserialize)]
struct RawNodes<T> {
    #[serde(default = "Vec::new")]
    nodes: Vec<Option<T>>,
}

impl<T> Default for RawNodes<T> {
    fn default() -> Self {
        Self { nodes: Vec::new() }
    }
}

#[derive(Debug, Default, Deserialize)]
struct RawReviewersPr {
    #[serde(default)]
    id: String,
    #[serde(default)]
    state: String,
    author: Option<RawActor>,
    #[serde(rename = "reviewRequests", default)]
    review_requests: RawNodes<RawRequest>,
    #[serde(rename = "latestOpinionatedReviews", default)]
    latest_opinionated_reviews: RawNodes<RawReview>,
    #[serde(rename = "latestReviews", default)]
    latest_reviews: RawNodes<RawReview>,
}

const REVIEWERS_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    viewerPermission
    pullRequest(number:$number){
      id state author{ login }
      reviewRequests(first:100){ nodes { asCodeOwner requestedReviewer {
        __typename
        ... on User { login name avatarUrl }
        ... on Team { combinedSlug name }
        ... on EnterpriseTeam { combinedSlug name }
        ... on Bot { login avatarUrl }
        ... on Mannequin { login avatarUrl }
      } } }
      latestOpinionatedReviews(first:100){ nodes { state author { login avatarUrl __typename ... on User { name } } } }
      latestReviews(first:100){ nodes { state author { login avatarUrl __typename ... on User { name } } } }
    }
  }
  viewer{ login }
}";

fn same_login(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

/// Whether the viewer may add or remove review requests: write-ish access
/// (`ADMIN`/`MAINTAIN`/`WRITE`/`TRIAGE`) to a pull request that is open.
pub fn viewer_can_request_reviews(permission: Option<&str>, pr_state: &str) -> bool {
    pr_state == "OPEN" && matches!(permission, Some("ADMIN" | "MAINTAIN" | "WRITE" | "TRIAGE"))
}

/// A person (or bot) row from a requested reviewer or a review's author.
/// `Bot` is a bot; `Mannequin` (an unclaimed imported account) and
/// everything else count as a user.
fn actor_row(
    actor: &RawActor,
    state: ReviewerState,
    as_code_owner: bool,
    viewer: Option<&str>,
) -> Option<Reviewer> {
    let login = actor.login.clone()?;
    Some(Reviewer {
        kind: if actor.typename == "Bot" {
            ReviewerKind::Bot
        } else {
            ReviewerKind::User
        },
        is_viewer: viewer.is_some_and(|v| same_login(v, &login)),
        login,
        name: actor.name.clone().filter(|n| !n.is_empty()),
        avatar_url: actor.avatar_url.clone(),
        state,
        as_code_owner,
    })
}

/// Builds the sorted rows (docs/design.md §43 "行"). Pure.
///
/// A reviewer with a pending request is `awaiting` (a re-request included).
/// Otherwise the latest opinionated review decides (`APPROVED`,
/// `CHANGES_REQUESTED`), then a `COMMENTED` latest review — except the
/// author's own, which is a reply on their own pull request. Anyone else is
/// not listed. Order: state, then login ascending.
fn build_reviewers(pr: &RawReviewersPr, viewer: Option<&str>) -> Vec<Reviewer> {
    let author = pr.author.as_ref().and_then(|a| a.login.as_deref());
    let mut rows: Vec<Reviewer> = Vec::new();

    for request in pr.review_requests.nodes.iter().flatten() {
        let row = match &request.requested_reviewer {
            None => Some(Reviewer {
                kind: ReviewerKind::HiddenTeam,
                login: String::new(),
                name: None,
                avatar_url: None,
                state: ReviewerState::Awaiting,
                as_code_owner: request.as_code_owner,
                is_viewer: false,
            }),
            Some(a) if a.typename == "Team" => a.combined_slug.clone().map(|login| Reviewer {
                kind: ReviewerKind::Team,
                login,
                name: a.name.clone().filter(|n| !n.is_empty()),
                avatar_url: None,
                state: ReviewerState::Awaiting,
                as_code_owner: request.as_code_owner,
                is_viewer: false,
            }),
            // An enterprise team can't be acted on from serpiff: shown like a
            // Team the viewer cannot see, but with its name.
            Some(a) if a.typename == "EnterpriseTeam" => Some(Reviewer {
                kind: ReviewerKind::HiddenTeam,
                login: a.combined_slug.clone().unwrap_or_default(),
                name: a.name.clone().filter(|n| !n.is_empty()),
                avatar_url: None,
                state: ReviewerState::Awaiting,
                as_code_owner: request.as_code_owner,
                is_viewer: false,
            }),
            Some(a) => actor_row(a, ReviewerState::Awaiting, request.as_code_owner, viewer),
        };
        rows.extend(row);
    }

    let listed = |rows: &[Reviewer], login: &str| {
        rows.iter()
            .any(|r| r.kind != ReviewerKind::Team && same_login(&r.login, login))
    };
    for (reviews, commented) in [
        (&pr.latest_opinionated_reviews, false),
        (&pr.latest_reviews, true),
    ] {
        for review in reviews.nodes.iter().flatten() {
            let (Some(author_actor), Some(state)) = (&review.author, review.state.as_deref())
            else {
                continue;
            };
            let state = match (state, commented) {
                ("APPROVED", false) => ReviewerState::Approved,
                ("CHANGES_REQUESTED", false) => ReviewerState::ChangesRequested,
                ("COMMENTED", true) => ReviewerState::Commented,
                _ => continue,
            };
            let Some(login) = author_actor.login.as_deref() else {
                continue;
            };
            if listed(&rows, login) {
                continue;
            }
            if state == ReviewerState::Commented && author.is_some_and(|a| same_login(a, login)) {
                continue;
            }
            rows.extend(actor_row(author_actor, state, false, viewer));
        }
    }

    rows.sort_by_cached_key(|r| (r.state, r.login.to_lowercase()));
    rows
}

fn parse_reviewers_response(response: &GraphqlResponse) -> Result<Reviewers> {
    if response.data.is_null() && !response.errors.is_empty() {
        return Err(Error::Github {
            status: 502,
            message: response.errors[0].message.clone(),
        });
    }
    let repo = response
        .data
        .get("repository")
        .filter(|v| !v.is_null())
        .ok_or_else(|| Error::Github {
            status: 404,
            message: response
                .errors
                .first()
                .map(|e| e.message.clone())
                .unwrap_or_else(|| "repository not found".to_string()),
        })?;
    let pr_value = repo
        .get("pullRequest")
        .filter(|v| !v.is_null())
        .ok_or_else(|| Error::Github {
            status: 404,
            message: response
                .errors
                .first()
                .map(|e| e.message.clone())
                .unwrap_or_else(|| "pull request not found".to_string()),
        })?;
    let pr: RawReviewersPr =
        serde_json::from_value(pr_value.clone()).map_err(|e| malformed(&e.to_string()))?;
    if pr.id.is_empty() {
        return Err(malformed("missing pullRequest.id"));
    }
    let viewer = response
        .data
        .pointer("/viewer/login")
        .and_then(|v| v.as_str());
    Ok(Reviewers {
        viewer_can_request: viewer_can_request_reviews(
            repo.get("viewerPermission").and_then(|v| v.as_str()),
            &pr.state,
        ),
        author_login: pr.author.as_ref().and_then(|a| a.login.clone()),
        reviewers: build_reviewers(&pr, viewer),
        pr_node_id: pr.id,
    })
}

/// Reads the Reviewers list of PR `number` of `owner/repo` in one GraphQL
/// request.
pub async fn pull_request_reviewers(
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<Reviewers> {
    pull_request_reviewers_at(DEFAULT_GRAPHQL_URL, token, owner, repo, number).await
}

/// Same as [`pull_request_reviewers`], against `url` — so it can be pointed
/// at a test server.
pub async fn pull_request_reviewers_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
) -> Result<Reviewers> {
    let variables = serde_json::json!({ "owner": owner, "name": repo, "number": number });
    let response = graphql_at(url, token, REVIEWERS_QUERY, variables).await?;
    parse_reviewers_response(&response)
}

mod details;
pub use details::*;
mod details_projects;
pub use details_projects::*;
mod stack;
pub use stack::*;
mod bot_events;
pub use bot_events::*;

// ---- candidates ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CandidateKind {
    User,
    Team,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SuggestedReason {
    Author,
    Commenter,
    Both,
}

/// One entry of the "add reviewers" dialog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ReviewerCandidate {
    pub kind: CandidateKind,
    /// A Team's is `org/slug`.
    pub login: String,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
    pub suggested_reason: Option<SuggestedReason>,
    /// Somebody a review was recently requested from through serpiff (§43
    /// "直近に依頼した人"); only for an empty query, and the first entries.
    pub recent: bool,
}

/// The most Recent candidates an empty query shows (docs/design.md §43).
pub const MAX_RECENT_CANDIDATES: usize = 5;

/// The most candidates the dialog gets (docs/design.md §43).
pub const MAX_REVIEWER_CANDIDATES: usize = 20;

/// Drops the pull request's author and everyone already requested (users and
/// teams alike; logins compare case-insensitively), then caps the list at
/// [`MAX_REVIEWER_CANDIDATES`]. When there are Teams too, at most 5 of them
/// are kept and Users give way, so a query that matches 20 people still shows
/// a Team that matches. Users come first. Pure.
pub fn filter_candidates(
    candidates: Vec<ReviewerCandidate>,
    author: Option<&str>,
    requested: &[String],
) -> Vec<ReviewerCandidate> {
    let (mut users, mut teams) = (Vec::new(), Vec::new());
    for c in exclude_candidates(candidates, author, requested) {
        if c.kind == CandidateKind::Team {
            teams.push(c);
        } else {
            users.push(c);
        }
    }
    teams.truncate(5);
    users.truncate(MAX_REVIEWER_CANDIDATES - teams.len());
    users.extend(teams);
    users
}

/// The part of [`filter_candidates`] that drops the author (users only), the
/// already requested and repeats, keeping the order. Pure.
fn exclude_candidates(
    candidates: Vec<ReviewerCandidate>,
    author: Option<&str>,
    requested: &[String],
) -> Vec<ReviewerCandidate> {
    let mut seen: HashSet<(bool, String)> = HashSet::new();
    candidates
        .into_iter()
        .filter(|c| {
            let is_team = c.kind == CandidateKind::Team;
            !(!is_team && author.is_some_and(|a| same_login(a, &c.login)))
                && !requested.iter().any(|r| same_login(r, &c.login))
                && seen.insert((is_team, c.login.to_lowercase()))
        })
        .collect()
}

/// The candidates for an empty query (docs/design.md §43 "直近に依頼した人"):
/// `recent` (newest first, users and Teams mixed in that order; made
/// `recent: true`) cleaned like [`filter_candidates`] and cut to
/// [`MAX_RECENT_CANDIDATES`] AFTER the exclusions, then `suggested` without
/// whoever is in Recent (their `suggested_reason` moves to the Recent entry),
/// all capped at [`MAX_REVIEWER_CANDIDATES`]. Pure.
pub fn recent_then_suggested(
    recent: &[ReviewerCandidate],
    suggested: Vec<ReviewerCandidate>,
    author: Option<&str>,
    requested: &[String],
) -> Vec<ReviewerCandidate> {
    let mut recent = exclude_candidates(recent.to_vec(), author, requested);
    recent.truncate(MAX_RECENT_CANDIDATES);
    for r in &mut recent {
        r.recent = true;
    }
    let mut rest = Vec::new();
    for s in filter_candidates(suggested, author, requested) {
        match recent
            .iter_mut()
            .find(|r| r.kind == s.kind && same_login(&r.login, &s.login))
        {
            Some(r) => r.suggested_reason = s.suggested_reason,
            None => rest.push(s),
        }
    }
    recent.extend(rest);
    recent.truncate(MAX_REVIEWER_CANDIDATES);
    recent
}

fn suggested_reason(is_author: bool, is_commenter: bool) -> Option<SuggestedReason> {
    match (is_author, is_commenter) {
        (true, true) => Some(SuggestedReason::Both),
        (true, false) => Some(SuggestedReason::Author),
        (false, true) => Some(SuggestedReason::Commenter),
        (false, false) => None,
    }
}

const SUGGESTED_REVIEWERS_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      author{ login }
      reviewRequests(first:100){ nodes { requestedReviewer {
        __typename
        ... on User { login }
        ... on Team { combinedSlug }
        ... on EnterpriseTeam { combinedSlug }
        ... on Bot { login }
        ... on Mannequin { login }
      } } }
      suggestedReviewers { isAuthor isCommenter reviewer { login name avatarUrl } }
    }
  }
}";

const ASSIGNABLE_USERS_QUERY: &str = "
query($owner:String!,$name:String!,$number:Int!,$q:String!){
  repository(owner:$owner,name:$name){
    owner{ __typename }
    assignableUsers(query:$q,first:20){ nodes { login name avatarUrl } }
    pullRequest(number:$number){
      author{ login }
      reviewRequests(first:100){ nodes { requestedReviewer {
        __typename
        ... on User { login }
        ... on Team { combinedSlug }
        ... on EnterpriseTeam { combinedSlug }
        ... on Bot { login }
        ... on Mannequin { login }
      } } }
    }
  }
}";

const ORGANIZATION_TEAMS_QUERY: &str = "
query($owner:String!,$q:String!){
  organization(login:$owner){ teams(query:$q,first:20){ nodes { combinedSlug name avatarUrl } } }
}";

#[derive(Debug, Deserialize)]
struct RawCandidateUser {
    login: Option<String>,
    name: Option<String>,
    #[serde(rename = "avatarUrl")]
    avatar_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawSuggested {
    #[serde(rename = "isAuthor", default)]
    is_author: bool,
    #[serde(rename = "isCommenter", default)]
    is_commenter: bool,
    reviewer: Option<RawCandidateUser>,
}

fn user_candidate(
    u: RawCandidateUser,
    reason: Option<SuggestedReason>,
) -> Option<ReviewerCandidate> {
    Some(ReviewerCandidate {
        kind: CandidateKind::User,
        login: u.login?,
        name: u.name.filter(|n| !n.is_empty()),
        avatar_url: u.avatar_url,
        suggested_reason: reason,
        recent: false,
    })
}

/// The logins already requested, from `pullRequest.reviewRequests` (a Team
/// as `org/slug`; a hidden Team has none).
fn requested_logins(pr: &RawReviewersPr) -> Vec<String> {
    pr.review_requests
        .nodes
        .iter()
        .flatten()
        .filter_map(|r| r.requested_reviewer.as_ref())
        .filter_map(|a| {
            if matches!(a.typename.as_str(), "Team" | "EnterpriseTeam") {
                a.combined_slug.clone()
            } else {
                a.login.clone()
            }
        })
        .collect()
}

fn candidates_repo(response: &GraphqlResponse) -> Result<&serde_json::Value> {
    if response.data.is_null() && !response.errors.is_empty() {
        return Err(Error::Github {
            status: 502,
            message: response.errors[0].message.clone(),
        });
    }
    response
        .data
        .get("repository")
        .filter(|v| !v.is_null())
        .filter(|r| r.get("pullRequest").is_some_and(|p| !p.is_null()))
        .ok_or_else(|| Error::Github {
            status: 404,
            message: response
                .errors
                .first()
                .map(|e| e.message.clone())
                .unwrap_or_else(|| "pull request not found".to_string()),
        })
}

fn nodes_of<T: serde::de::DeserializeOwned>(v: Option<&serde_json::Value>) -> Vec<T> {
    v.and_then(|n| n.get("nodes"))
        .and_then(|n| n.as_array())
        .map(|a| {
            a.iter()
                .filter(|x| !x.is_null())
                .filter_map(|x| serde_json::from_value(x.clone()).ok())
                .collect()
        })
        .unwrap_or_default()
}

/// Builds the candidates for an empty query from the response of
/// [`SUGGESTED_REVIEWERS_QUERY`] and the `recent` ones the caller read from
/// the store ([`recent_then_suggested`]). Pure given the response.
fn parse_suggested_response(
    response: &GraphqlResponse,
    recent: &[ReviewerCandidate],
) -> Result<Vec<ReviewerCandidate>> {
    let repo = candidates_repo(response)?;
    let pr_value = &repo["pullRequest"];
    let pr: RawReviewersPr =
        serde_json::from_value(pr_value.clone()).map_err(|e| malformed(&e.to_string()))?;
    let suggested: Vec<RawSuggested> = pr_value
        .get("suggestedReviewers")
        .and_then(|s| s.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| serde_json::from_value(x.clone()).ok())
                .collect()
        })
        .unwrap_or_default();
    let candidates = suggested
        .into_iter()
        .filter_map(|s| {
            let reason = suggested_reason(s.is_author, s.is_commenter);
            user_candidate(s.reviewer?, reason)
        })
        .collect();
    Ok(recent_then_suggested(
        recent,
        candidates,
        pr.author.as_ref().and_then(|a| a.login.as_deref()),
        &requested_logins(&pr),
    ))
}

/// Candidates to request a review from (docs/design.md §43 "依頼を足す
/// ダイアログ"): with an empty `q`, GitHub's `suggestedReviewers`; otherwise
/// the repository's `assignableUsers(query:)` and, when the owner is an
/// Organization, its `teams(query:)`. A failing Teams lookup (a token without
/// `read:org`) leaves the Teams out rather than failing the search. `recent`
/// (from the store, newest first) goes first when `q` is empty and is ignored
/// for a search.
pub async fn reviewer_candidates(
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    q: &str,
    recent: &[ReviewerCandidate],
) -> Result<Vec<ReviewerCandidate>> {
    reviewer_candidates_at(DEFAULT_GRAPHQL_URL, token, owner, repo, number, q, recent).await
}

/// Same as [`reviewer_candidates`], against `url`.
pub async fn reviewer_candidates_at(
    url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    q: &str,
    recent: &[ReviewerCandidate],
) -> Result<Vec<ReviewerCandidate>> {
    let q = q.trim();
    let mut variables = serde_json::json!({ "owner": owner, "name": repo, "number": number });
    if q.is_empty() {
        let response = graphql_at(url, token, SUGGESTED_REVIEWERS_QUERY, variables).await?;
        return parse_suggested_response(&response, recent);
    }
    variables["q"] = q.into();
    // The Teams lookup does not wait for the owner's type: for a User owner
    // `organization(login:)` is a NOT_FOUND and its result is dropped. So in a
    // repository owned by a User that query comes back empty every time: a
    // trade of one wasted request for not waiting on the owner's type first.
    let team_vars = serde_json::json!({ "owner": owner, "q": q });
    let (response, teams) = tokio::join!(
        graphql_at(url, token, ASSIGNABLE_USERS_QUERY, variables),
        graphql_at(url, token, ORGANIZATION_TEAMS_QUERY, team_vars),
    );
    let response = response?;
    let repo_value = candidates_repo(&response)?;
    let pr: RawReviewersPr = serde_json::from_value(repo_value["pullRequest"].clone())
        .map_err(|e| malformed(&e.to_string()))?;
    let mut candidates: Vec<ReviewerCandidate> =
        nodes_of::<RawCandidateUser>(repo_value.get("assignableUsers"))
            .into_iter()
            .filter_map(|u| user_candidate(u, None))
            .collect();
    let owner_is_org = repo_value
        .pointer("/owner/__typename")
        .and_then(|v| v.as_str())
        == Some("Organization");
    if owner_is_org {
        match teams {
            Ok(r) => {
                let teams = r.data.pointer("/organization/teams");
                candidates.extend(nodes_of::<RawActor>(teams).into_iter().filter_map(|t| {
                    Some(ReviewerCandidate {
                        kind: CandidateKind::Team,
                        login: t.combined_slug?,
                        name: t.name.filter(|n| !n.is_empty()),
                        avatar_url: t.avatar_url,
                        suggested_reason: None,
                        recent: false,
                    })
                }));
            }
            Err(e) => {
                tracing::warn!(error = %e, "reviewer candidates: Teams lookup failed; leaving Teams out")
            }
        }
    }
    Ok(filter_candidates(
        candidates,
        pr.author.as_ref().and_then(|a| a.login.as_deref()),
        &requested_logins(&pr),
    ))
}

// ---- writes ----

const REQUEST_REVIEWS_MUTATION: &str = "
mutation($input: RequestReviewsByLoginInput!){ requestReviewsByLogin(input:$input){ pullRequest { id } } }";

/// `requestReviewsByLogin` input: `union: true` adds to the existing
/// requests, and re-requests a reviewer who already reviewed. Teams are
/// `org/slug`. Bots are never sent from here (docs/design.md §43); the route
/// refuses them before this is built.
fn build_request_reviews_input(
    pr_node_id: &str,
    users: &[String],
    teams: &[String],
) -> serde_json::Value {
    serde_json::json!({
        "pullRequestId": pr_node_id,
        "userLogins": users,
        "teamSlugs": teams,
        "union": true,
    })
}

/// Requests reviews from `users` and `teams` (`org/slug`) on the pull request
/// `pr_node_id`. GitHub silently ignores people without access and the PR's
/// author themselves, so callers compare with [`not_added`].
pub async fn request_reviews(
    token: &str,
    pr_node_id: &str,
    users: &[String],
    teams: &[String],
) -> Result<()> {
    request_reviews_at(DEFAULT_GRAPHQL_URL, token, pr_node_id, users, teams).await
}

/// Same as [`request_reviews`], against `url`.
pub async fn request_reviews_at(
    url: &str,
    token: &str,
    pr_node_id: &str,
    users: &[String],
    teams: &[String],
) -> Result<()> {
    let input = build_request_reviews_input(pr_node_id, users, teams);
    let variables = serde_json::json!({ "input": input });
    let response = graphql_at(url, token, REQUEST_REVIEWS_MUTATION, variables).await?;
    parse_merge_mutation_response(&response, "requestReviewsByLogin").map(|_| ())
}

/// Of the `users` and `teams` that were requested, the ones that are not an
/// `awaiting` row of `reviewers` — what GitHub silently dropped. Users first,
/// then Teams, each in the order asked. Pure.
pub fn not_added(users: &[String], teams: &[String], reviewers: &[Reviewer]) -> Vec<String> {
    let awaiting = |kind_is_team: bool, login: &str| {
        reviewers.iter().any(|r| {
            r.state == ReviewerState::Awaiting
                && (r.kind == ReviewerKind::Team) == kind_is_team
                && same_login(&r.login, login)
        })
    };
    users
        .iter()
        .filter(|u| !awaiting(false, u))
        .chain(teams.iter().filter(|t| !awaiting(true, t)))
        .cloned()
        .collect()
}

/// The JSON body of the REST removal: Teams as bare slugs.
fn build_remove_requests_body(users: &[String], teams: &[String]) -> serde_json::Value {
    let slugs: Vec<&str> = teams
        .iter()
        .map(|t| t.rsplit_once('/').map_or(t.as_str(), |(_, slug)| slug))
        .collect();
    serde_json::json!({ "reviewers": users, "team_reviewers": slugs })
}

/// Removes the review requests of `users` and `teams` (`org/slug`) from PR
/// `number` of `owner/repo` (`DELETE .../requested_reviewers`) — only those,
/// unlike GraphQL's `requestReviews(union: false)` (docs/design.md §43).
pub async fn remove_review_requests(
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    users: &[String],
    teams: &[String],
) -> Result<()> {
    remove_review_requests_at(DEFAULT_API_BASE, token, owner, repo, number, users, teams).await
}

/// Same as [`remove_review_requests`], against `base_url` (no trailing slash).
pub async fn remove_review_requests_at(
    base_url: &str,
    token: &str,
    owner: &str,
    repo: &str,
    number: u64,
    users: &[String],
    teams: &[String],
) -> Result<()> {
    let url = format!("{base_url}/repos/{owner}/{repo}/pulls/{number}/requested_reviewers");
    let response = http_client()
        .delete(&url)
        .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header(reqwest::header::USER_AGENT, "serpiff")
        .json(&build_remove_requests_body(users, teams))
        .send()
        .await?;
    let status = response.status();
    let headers = response.headers().clone();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        rest_state::note_response(base_url, status.as_u16(), &headers, &text);
        let message = github_error_message(&text);
        return Err(Error::Github {
            status: status.as_u16(),
            message: bounded_error_message(message),
        });
    }
    rest_state::note_response(base_url, status.as_u16(), &headers, "");
    Ok(())
}

#[cfg(test)]
mod reviewers_tests {
    use super::*;
    use serde_json::json;

    fn pr(v: serde_json::Value) -> RawReviewersPr {
        serde_json::from_value(v).unwrap()
    }

    fn user(login: &str) -> serde_json::Value {
        json!({ "__typename": "User", "login": login, "name": null, "avatarUrl": "a" })
    }

    fn review(state: &str, login: &str) -> serde_json::Value {
        json!({ "state": state, "author": user(login) })
    }

    fn requested(login: &str) -> serde_json::Value {
        json!({ "asCodeOwner": false, "requestedReviewer": user(login) })
    }

    fn rows(v: serde_json::Value, viewer: Option<&str>) -> Vec<(String, ReviewerState)> {
        build_reviewers(&pr(v), viewer)
            .into_iter()
            .map(|r| (r.login, r.state))
            .collect()
    }

    use ReviewerState::*;

    #[test]
    fn a_pending_request_wins_over_an_earlier_review() {
        let v = json!({
            "reviewRequests": { "nodes": [requested("bob")] },
            "latestOpinionatedReviews": { "nodes": [review("APPROVED", "bob")] },
            "latestReviews": { "nodes": [review("APPROVED", "bob")] },
        });
        assert_eq!(rows(v, None), vec![("bob".into(), Awaiting)]);
    }

    #[test]
    fn approve_then_comment_stays_approved() {
        let v = json!({
            "latestOpinionatedReviews": { "nodes": [review("APPROVED", "bob")] },
            "latestReviews": { "nodes": [review("COMMENTED", "bob")] },
        });
        assert_eq!(rows(v, None), vec![("bob".into(), Approved)]);
    }

    #[test]
    fn changes_requested_and_comment_only_reviewers() {
        let v = json!({
            "latestOpinionatedReviews": { "nodes": [review("CHANGES_REQUESTED", "cy")] },
            "latestReviews": { "nodes": [review("CHANGES_REQUESTED", "cy"), review("COMMENTED", "di")] },
        });
        assert_eq!(
            rows(v, None),
            vec![("cy".into(), ChangesRequested), ("di".into(), Commented)]
        );
    }

    #[test]
    fn dismissed_and_pending_reviews_are_not_rows() {
        let v = json!({
            "latestReviews": { "nodes": [review("DISMISSED", "bob"), review("PENDING", "cy")] },
        });
        assert!(rows(v, None).is_empty());
    }

    #[test]
    fn the_authors_own_comment_is_not_a_row() {
        let v = json!({
            "author": { "login": "Alice" },
            "latestReviews": { "nodes": [review("COMMENTED", "alice"), review("COMMENTED", "bob")] },
        });
        assert_eq!(rows(v, None), vec![("bob".into(), Commented)]);
    }

    #[test]
    fn an_invisible_team_is_a_hidden_team_row() {
        let v = json!({ "reviewRequests": { "nodes": [
            { "asCodeOwner": true, "requestedReviewer": null }
        ] } });
        let got = build_reviewers(&pr(v), None);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].kind, ReviewerKind::HiddenTeam);
        assert_eq!(got[0].state, Awaiting);
        assert!(got[0].as_code_owner);
        assert_eq!(got[0].login, "");
    }

    #[test]
    fn an_enterprise_team_is_a_hidden_team_row_with_its_slug() {
        let v = json!({ "reviewRequests": { "nodes": [
            { "asCodeOwner": false, "requestedReviewer":
              { "__typename": "EnterpriseTeam", "combinedSlug": "ent/core", "name": "Core" } }
        ] } });
        let got = build_reviewers(&pr(v), None);
        assert_eq!(got[0].kind, ReviewerKind::HiddenTeam);
        assert_eq!(got[0].login, "ent/core");
        assert_eq!(got[0].state, Awaiting);
    }

    #[test]
    fn a_team_is_listed_by_its_combined_slug() {
        let v = json!({ "reviewRequests": { "nodes": [
            { "asCodeOwner": false, "requestedReviewer":
              { "__typename": "Team", "combinedSlug": "acme/core", "name": "Core" } }
        ] } });
        let got = build_reviewers(&pr(v), None);
        assert_eq!(got[0].kind, ReviewerKind::Team);
        assert_eq!(got[0].login, "acme/core");
        assert_eq!(got[0].name.as_deref(), Some("Core"));
    }

    #[test]
    fn bots_and_mannequins_keep_their_kind() {
        let v = json!({ "reviewRequests": { "nodes": [
            { "asCodeOwner": false, "requestedReviewer":
              { "__typename": "Bot", "login": "copilot-pull-request-reviewer", "avatarUrl": "b" } },
            { "asCodeOwner": false, "requestedReviewer":
              { "__typename": "Mannequin", "login": "ghost-imported", "avatarUrl": "m" } },
        ] },
        "latestOpinionatedReviews": { "nodes": [
            { "state": "APPROVED", "author": { "__typename": "Bot", "login": "robot", "avatarUrl": "r" } }
        ] } });
        let got = build_reviewers(&pr(v), None);
        let kinds: Vec<_> = got.iter().map(|r| (r.login.as_str(), r.kind)).collect();
        assert_eq!(
            kinds,
            vec![
                ("copilot-pull-request-reviewer", ReviewerKind::Bot),
                ("ghost-imported", ReviewerKind::User),
                ("robot", ReviewerKind::Bot),
            ]
        );
    }

    #[test]
    fn rows_are_ordered_by_state_then_login() {
        let v = json!({
            "reviewRequests": { "nodes": [requested("zed"), requested("Amy")] },
            "latestOpinionatedReviews": { "nodes": [
                review("APPROVED", "bob"), review("CHANGES_REQUESTED", "yan"),
                review("APPROVED", "abe"), review("CHANGES_REQUESTED", "cat")] },
            "latestReviews": { "nodes": [review("COMMENTED", "dee")] },
        });
        let got: Vec<_> = rows(v, None).into_iter().map(|(l, _)| l).collect();
        assert_eq!(got, ["Amy", "zed", "cat", "yan", "abe", "bob", "dee"]);
    }

    #[test]
    fn the_viewers_own_row_is_marked() {
        let v = json!({ "reviewRequests": { "nodes": [requested("Me"), requested("you")] } });
        let got = build_reviewers(&pr(v), Some("me"));
        assert!(got.iter().find(|r| r.login == "Me").unwrap().is_viewer);
        assert!(!got.iter().find(|r| r.login == "you").unwrap().is_viewer);
    }

    #[test]
    fn viewer_can_request_needs_permission_and_an_open_pr() {
        for p in ["ADMIN", "MAINTAIN", "WRITE", "TRIAGE"] {
            assert!(viewer_can_request_reviews(Some(p), "OPEN"), "{p}");
            assert!(!viewer_can_request_reviews(Some(p), "CLOSED"), "{p}");
            assert!(!viewer_can_request_reviews(Some(p), "MERGED"), "{p}");
        }
        assert!(!viewer_can_request_reviews(Some("READ"), "OPEN"));
        assert!(!viewer_can_request_reviews(None, "OPEN"));
    }

    #[test]
    fn the_response_gives_the_node_id_author_and_permission() {
        let response = GraphqlResponse {
            data: json!({
                "repository": {
                    "viewerPermission": "WRITE",
                    "pullRequest": { "id": "PR_1", "state": "OPEN", "author": { "login": "al" },
                        "reviewRequests": { "nodes": [requested("me")] } },
                },
                "viewer": { "login": "me" },
            }),
            errors: Vec::new(),
        };
        let got = parse_reviewers_response(&response).unwrap();
        assert_eq!(got.pr_node_id, "PR_1");
        assert_eq!(got.author_login.as_deref(), Some("al"));
        assert!(got.viewer_can_request);
        assert!(got.reviewers[0].is_viewer);
    }

    #[test]
    fn a_missing_pull_request_is_a_404() {
        let response = GraphqlResponse {
            data: json!({ "repository": { "viewerPermission": "WRITE", "pullRequest": null } }),
            errors: Vec::new(),
        };
        assert!(matches!(
            parse_reviewers_response(&response),
            Err(Error::Github { status: 404, .. })
        ));
    }

    fn cand(kind: CandidateKind, login: &str) -> ReviewerCandidate {
        ReviewerCandidate {
            kind,
            login: login.into(),
            name: None,
            avatar_url: None,
            suggested_reason: None,
            recent: false,
        }
    }

    #[test]
    fn candidates_drop_the_author_and_whoever_is_requested() {
        let all = vec![
            cand(CandidateKind::User, "Author"),
            cand(CandidateKind::User, "asked"),
            cand(CandidateKind::User, "free"),
            cand(CandidateKind::Team, "acme/asked-team"),
            cand(CandidateKind::Team, "acme/free-team"),
            cand(CandidateKind::User, "free"),
        ];
        let got = filter_candidates(
            all,
            Some("author"),
            &["ASKED".to_string(), "acme/asked-team".to_string()],
        );
        let logins: Vec<_> = got.iter().map(|c| c.login.as_str()).collect();
        assert_eq!(logins, ["free", "acme/free-team"]);
    }

    #[test]
    fn candidates_are_capped_and_keep_room_for_teams() {
        let users: Vec<_> = (0..25)
            .map(|i| cand(CandidateKind::User, &format!("u{i:02}")))
            .collect();
        assert_eq!(filter_candidates(users.clone(), None, &[]).len(), 20);
        let mut mixed = users;
        mixed.push(cand(CandidateKind::Team, "acme/t"));
        let got = filter_candidates(mixed, None, &[]);
        assert_eq!(got.len(), 20);
        assert_eq!(got.last().unwrap().login, "acme/t");
    }

    #[test]
    fn suggested_reviewers_carry_their_reason() {
        let response = GraphqlResponse {
            data: json!({ "repository": { "pullRequest": {
                "author": { "login": "al" },
                "reviewRequests": { "nodes": [requested("asked")] },
                "suggestedReviewers": [
                    { "isAuthor": true, "isCommenter": true, "reviewer": { "login": "both", "name": "B", "avatarUrl": "x" } },
                    { "isAuthor": true, "isCommenter": false, "reviewer": { "login": "auth", "name": null, "avatarUrl": "x" } },
                    { "isAuthor": false, "isCommenter": true, "reviewer": { "login": "comm", "name": "", "avatarUrl": "x" } },
                    { "isAuthor": true, "isCommenter": false, "reviewer": { "login": "al", "name": null, "avatarUrl": "x" } },
                    { "isAuthor": true, "isCommenter": false, "reviewer": { "login": "asked", "name": null, "avatarUrl": "x" } },
                ],
            } } }),
            errors: Vec::new(),
        };
        let got = parse_suggested_response(&response, &[]).unwrap();
        let got: Vec<_> = got
            .iter()
            .map(|c| (c.login.as_str(), c.suggested_reason))
            .collect();
        assert_eq!(
            got,
            [
                ("both", Some(SuggestedReason::Both)),
                ("auth", Some(SuggestedReason::Author)),
                ("comm", Some(SuggestedReason::Commenter)),
            ]
        );
    }

    fn logins(v: &[ReviewerCandidate]) -> Vec<(&str, bool)> {
        v.iter().map(|c| (c.login.as_str(), c.recent)).collect()
    }

    #[test]
    fn recent_come_first_mixed_and_cut_to_five_after_exclusions() {
        let recent: Vec<_> = [
            cand(CandidateKind::User, "Author"),
            cand(CandidateKind::Team, "acme/t1"),
            cand(CandidateKind::User, "asked"),
            cand(CandidateKind::User, "a"),
            cand(CandidateKind::User, "A"),
            cand(CandidateKind::Team, "acme/t2"),
            cand(CandidateKind::User, "b"),
            cand(CandidateKind::User, "c"),
            cand(CandidateKind::User, "d"),
        ]
        .into();
        let suggested = vec![cand(CandidateKind::User, "s1")];
        let got = recent_then_suggested(&recent, suggested, Some("author"), &["asked".into()]);
        assert_eq!(
            logins(&got),
            [
                ("acme/t1", true),
                ("a", true),
                ("acme/t2", true),
                ("b", true),
                ("c", true),
                ("s1", false),
            ]
        );
    }

    #[test]
    fn someone_in_both_shows_once_in_recent_with_the_suggested_reason() {
        let recent = vec![
            cand(CandidateKind::User, "Bob"),
            cand(CandidateKind::User, "x"),
        ];
        let mut sug = cand(CandidateKind::User, "bob");
        sug.suggested_reason = Some(SuggestedReason::Both);
        let got = recent_then_suggested(
            &recent,
            vec![sug, cand(CandidateKind::User, "y")],
            None,
            &[],
        );
        assert_eq!(logins(&got), [("Bob", true), ("x", true), ("y", false)]);
        assert_eq!(got[0].suggested_reason, Some(SuggestedReason::Both));
        assert_eq!(got[1].suggested_reason, None);
    }

    #[test]
    fn recent_and_suggested_are_capped_at_the_candidate_limit() {
        let recent: Vec<_> = (0..8)
            .map(|i| cand(CandidateKind::User, &format!("r{i}")))
            .collect();
        let suggested: Vec<_> = (0..25)
            .map(|i| cand(CandidateKind::User, &format!("s{i:02}")))
            .collect();
        let got = recent_then_suggested(&recent, suggested, None, &[]);
        assert_eq!(got.len(), MAX_REVIEWER_CANDIDATES);
        assert_eq!(got.iter().filter(|c| c.recent).count(), 5);
    }

    fn row(kind: ReviewerKind, login: &str, state: ReviewerState) -> Reviewer {
        Reviewer {
            kind,
            login: login.into(),
            name: None,
            avatar_url: None,
            state,
            as_code_owner: false,
            is_viewer: false,
        }
    }

    #[test]
    fn not_added_lists_what_is_not_awaiting() {
        let rows = vec![
            row(ReviewerKind::User, "in", Awaiting),
            row(ReviewerKind::User, "reviewed", Approved),
            row(ReviewerKind::Team, "acme/in", Awaiting),
        ];
        let users = ["IN".to_string(), "reviewed".to_string(), "gone".to_string()];
        let teams = ["acme/in".to_string(), "acme/gone".to_string()];
        assert_eq!(
            not_added(&users, &teams, &rows),
            ["reviewed", "gone", "acme/gone"]
        );
        // A user and a team with the same text are different things.
        assert_eq!(not_added(&["acme/in".to_string()], &[], &rows), ["acme/in"]);
    }

    #[test]
    fn the_removal_body_sends_team_slugs_only() {
        let body = build_remove_requests_body(
            &["bob".to_string()],
            &["acme/core".to_string(), "plain".to_string()],
        );
        assert_eq!(
            body,
            json!({ "reviewers": ["bob"], "team_reviewers": ["core", "plain"] })
        );
    }

    #[test]
    fn the_request_input_adds_with_union() {
        let input =
            build_request_reviews_input("PR_1", &["bob".to_string()], &["acme/core".to_string()]);
        assert_eq!(
            input,
            json!({ "pullRequestId": "PR_1", "userLogins": ["bob"],
                    "teamSlugs": ["acme/core"], "union": true })
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deserializes_sample_pull_request_response() {
        // A trimmed-down real GitHub API response, keeping only the fields
        // serpiff reads.
        let json = r#"{
            "number": 42,
            "title": "Add widget support",
            "head": {
                "sha": "abcdef0123456789abcdef0123456789abcdef01",
                "ref": "feature/widgets"
            },
            "base": {
                "sha": "0000000000000000000000000000000000000000",
                "ref": "main"
            },
            "state": "open",
            "user": { "login": "someone" }
        }"#;

        let response: PullRequestResponse = serde_json::from_str(json).expect("parse");
        let pr: PullRequest = response.try_into().expect("convert");

        assert_eq!(pr.number, 42);
        assert_eq!(pr.title, "Add widget support");
        assert_eq!(
            pr.head_sha.to_string(),
            "abcdef0123456789abcdef0123456789abcdef01"
        );
        assert_eq!(pr.base_ref, "main");
        assert_eq!(pr.head_ref, "feature/widgets");
        assert!(pr.open);
        assert_eq!(pr.origin_base_ref(), "origin/main");
        // No `repo` objects in this payload: unknown counts as a fork.
        assert!(pr.cross_repository);
    }

    fn pr_with_repos(head_repo: &str, base_repo: &str) -> PullRequest {
        let json = format!(
            r#"{{
                "number": 1, "title": "t",
                "head": {{ "sha": "abcdef0123456789abcdef0123456789abcdef01", "ref": "main",
                           "repo": {head_repo} }},
                "base": {{ "sha": "0000000000000000000000000000000000000000", "ref": "main",
                           "repo": {base_repo} }}
            }}"#
        );
        let response: PullRequestResponse = serde_json::from_str(&json).expect("parse");
        response.try_into().expect("convert")
    }

    #[test]
    fn the_head_label_is_the_branch_name_except_for_a_fork_which_gets_owner_colon_branch() {
        let with_label = |head_repo: &str, label: &str| {
            let json = format!(
                r#"{{
                    "number": 1, "title": "t",
                    "head": {{ "sha": "abcdef0123456789abcdef0123456789abcdef01", "ref": "main",
                               "label": "{label}", "repo": {head_repo} }},
                    "base": {{ "sha": "0000000000000000000000000000000000000000", "ref": "main",
                               "repo": {{ "full_name": "o/r" }} }}
                }}"#
            );
            let response: PullRequestResponse = serde_json::from_str(&json).expect("parse");
            PullRequest::try_from(response).expect("convert")
        };
        let same = with_label(r#"{ "full_name": "o/r" }"#, "o:main");
        assert_eq!(same.head_label, "main");
        let fork = with_label(r#"{ "full_name": "someone/r" }"#, "someone:main");
        assert_eq!(fork.head_label, "someone:main");
        // A deleted fork still has its label.
        assert_eq!(with_label("null", "gone:main").head_label, "gone:main");
        // No label in the payload: the branch name.
        assert_eq!(
            pr_with_repos(
                r#"{ "full_name": "someone/r" }"#,
                r#"{ "full_name": "o/r" }"#
            )
            .head_label,
            "main"
        );
    }

    #[test]
    fn cross_repository_compares_full_names_ignoring_case() {
        let same = r#"{ "full_name": "Owner/Repo" }"#;
        let same_lower = r#"{ "full_name": "owner/repo" }"#;
        let fork = r#"{ "full_name": "someone/repo" }"#;
        assert!(!pr_with_repos(same, same_lower).cross_repository);
        assert!(pr_with_repos(fork, same).cross_repository);
        // The fork was deleted: GitHub reports `head.repo` as null.
        assert!(pr_with_repos("null", same).cross_repository);
    }

    #[test]
    fn percent_encode_query_keeps_branch_slashes_and_escapes_the_rest() {
        assert_eq!(
            percent_encode_query("noi:demo/perl-lsp"),
            "noi:demo/perl-lsp"
        );
        assert_eq!(
            percent_encode_query("o:a b#c&d+e%"),
            "o:a%20b%23c%26d%2Be%25"
        );
        assert_eq!(percent_encode_query("o:日"), "o:%E6%97%A5");
    }

    #[test]
    fn branch_pulls_url_filters_by_owner_and_branch_and_asks_for_every_state() {
        assert_eq!(
            branch_pulls_url("https://api.github.com", "noi", "serpiff", "demo/perl lsp"),
            "https://api.github.com/repos/noi/serpiff/pulls?head=noi:demo/perl%20lsp&state=all&per_page=100"
        );
    }

    fn list_pr(number: u64, open: bool, draft: bool, merged: bool) -> PullRequest {
        PullRequest {
            number,
            title: format!("t{number}"),
            head_sha: "a".repeat(40).parse().unwrap(),
            base_ref: "main".to_string(),
            head_ref: "feat".to_string(),
            head_label: "feat".to_string(),
            cross_repository: false,
            open,
            merged,
            draft,
        }
    }

    #[test]
    fn branch_pulls_pick_the_highest_open_one_draft_included() {
        // A draft with a higher number than the non-draft open one wins; a
        // closed one with a higher number than both does not.
        let picked = select_branch_pulls(vec![
            list_pr(3, true, false, false),
            list_pr(5, true, true, false),
            list_pr(9, false, false, true),
        ]);
        assert_eq!(picked.open.as_ref().map(|p| p.number), Some(5));
        // An open PR shows whatever heads the session has.
        let shown = picked.shown(&[], None).unwrap();
        assert_eq!(shown.number, 5);
        assert_eq!(shown.branch_pr_state(), BranchPrState::Draft);
    }

    #[test]
    fn branch_pulls_show_the_highest_closed_one_with_a_known_head_when_none_is_open() {
        let with_head = |mut pr: PullRequest, c: char| {
            pr.head_sha = c.to_string().repeat(40).parse().unwrap();
            pr
        };
        let picked = select_branch_pulls(vec![
            with_head(list_pr(4, false, false, false), 'a'),
            with_head(list_pr(8, false, false, true), 'a'),
            with_head(list_pr(6, false, false, false), 'a'),
            // Higher, but of an older branch of the same name.
            with_head(list_pr(9, false, false, true), 'b'),
        ]);
        assert_eq!(picked.open, None);
        let a: Sha = "a".repeat(40).parse().unwrap();
        let c: Sha = "c".repeat(40).parse().unwrap();
        let shown = picked.shown(&[&c, &a], None).unwrap();
        assert_eq!(shown.number, 8);
        assert_eq!(shown.branch_pr_state(), BranchPrState::Merged);
        // No head matches: nothing is shown.
        assert_eq!(picked.shown(&[&c], None), None);
        assert_eq!(select_branch_pulls(vec![]), BranchPulls::default());
    }

    #[test]
    fn branch_pulls_keep_the_stored_number_without_matching_its_head() {
        let with_head = |mut pr: PullRequest, c: char| {
            pr.head_sha = c.to_string().repeat(40).parse().unwrap();
            pr
        };
        let picked = select_branch_pulls(vec![
            // Rewritten on GitHub before the merge: no head of the session.
            with_head(list_pr(8, false, false, true), 'f'),
            with_head(list_pr(9, false, false, true), 'e'),
        ]);
        let a: Sha = "a".repeat(40).parse().unwrap();
        assert_eq!(picked.shown(&[&a], Some(8)).map(|p| p.number), Some(8));
        // Another number than the kept one still needs a matching head.
        assert_eq!(picked.shown(&[&a], Some(7)), None);
        assert_eq!(picked.shown(&[&a], None), None);
        // A kept number that is not in the response shows nothing.
        let none = select_branch_pulls(vec![]);
        assert_eq!(none.shown(&[&a], Some(8)), None);
        // An open PR still comes first.
        let open = select_branch_pulls(vec![
            list_pr(3, true, false, false),
            with_head(list_pr(8, false, false, true), 'f'),
        ]);
        assert_eq!(open.shown(&[&a], Some(8)).map(|p| p.number), Some(3));
    }

    #[test]
    fn branch_pr_state_tells_the_four_states_apart() {
        assert_eq!(
            list_pr(1, true, false, false).branch_pr_state(),
            BranchPrState::Open
        );
        assert_eq!(
            list_pr(1, true, true, false).branch_pr_state(),
            BranchPrState::Draft
        );
        assert_eq!(
            list_pr(1, false, false, false).branch_pr_state(),
            BranchPrState::Closed
        );
        assert_eq!(
            list_pr(1, false, false, true).branch_pr_state(),
            BranchPrState::Merged
        );
    }

    #[test]
    fn a_list_element_is_merged_by_merged_at_and_carries_draft() {
        let json = |state: &str, merged_at: &str, draft: bool| {
            format!(
                r#"{{
                "number": 1, "title": "t", "state": "{state}", "draft": {draft},
                "merged_at": {merged_at},
                "head": {{ "sha": "abcdef0123456789abcdef0123456789abcdef01", "ref": "f" }},
                "base": {{ "sha": "0000000000000000000000000000000000000000", "ref": "main" }}
            }}"#
            )
        };
        let parse = |j: String| -> PullRequest {
            serde_json::from_str::<PullRequestResponse>(&j)
                .unwrap()
                .try_into()
                .unwrap()
        };
        assert_eq!(
            parse(json("closed", r#""2026-11-01T00:00:00Z""#, false)).branch_pr_state(),
            BranchPrState::Merged
        );
        assert_eq!(
            parse(json("closed", "null", false)).branch_pr_state(),
            BranchPrState::Closed
        );
        assert_eq!(
            parse(json("open", "null", true)).branch_pr_state(),
            BranchPrState::Draft
        );
    }

    #[test]
    fn highest_numbered_picks_the_largest_pull_request_number() {
        let pr = |number: u64| PullRequest {
            number,
            title: format!("t{number}"),
            head_sha: "a".repeat(40).parse().unwrap(),
            base_ref: "main".to_string(),
            head_ref: "feat".to_string(),
            head_label: "feat".to_string(),
            cross_repository: false,
            open: true,
            merged: false,
            draft: false,
        };
        assert_eq!(highest_numbered(vec![]), None);
        assert_eq!(
            highest_numbered(vec![pr(3), pr(9), pr(5)]).map(|p| p.number),
            Some(9)
        );
    }

    #[test]
    fn a_closed_pull_request_is_not_open() {
        let json = r#"{
            "number": 1, "title": "t", "state": "closed",
            "head": { "sha": "abcdef0123456789abcdef0123456789abcdef01", "ref": "f" },
            "base": { "sha": "0000000000000000000000000000000000000000", "ref": "main" }
        }"#;
        let response: PullRequestResponse = serde_json::from_str(json).expect("parse");
        let pr: PullRequest = response.try_into().expect("convert");
        assert!(!pr.open);
    }

    #[test]
    fn gh_not_found_gives_actionable_error() {
        let io_err = std::io::Error::new(std::io::ErrorKind::NotFound, "no such file or directory");
        match map_gh_spawn_error(io_err) {
            Error::GithubAuth(msg) => {
                assert!(msg.contains("gh"), "message was: {msg:?}");
                assert!(msg.contains("cli.github.com"), "message was: {msg:?}");
                assert!(msg.contains("config.toml"), "message was: {msg:?}");
            }
            other => panic!("expected GithubAuth, got {other:?}"),
        }
    }

    #[test]
    fn other_spawn_errors_pass_through_as_io() {
        let io_err = std::io::Error::other("permission denied");
        match map_gh_spawn_error(io_err) {
            Error::Io(_) => {}
            other => panic!("expected Io, got {other:?}"),
        }
    }

    #[test]
    fn truncate_leaves_short_strings_untouched() {
        assert_eq!(truncate("short".to_string(), 500), "short");
    }

    #[test]
    fn truncate_shortens_and_marks_long_strings() {
        let long = "x".repeat(600);
        let truncated = truncate(long, 500);
        assert_eq!(truncated.len(), 503); // 500 + "..."
        assert!(truncated.ends_with("..."));
    }

    #[test]
    fn truncate_does_not_split_a_multibyte_char() {
        // 167 repeats of a 3-byte character = 501 bytes; a naive byte-index
        // truncation at 500 would land mid-character.
        let long = "\u{2603}".repeat(167);
        let truncated = truncate(long, 500);
        assert!(truncated.is_char_boundary(truncated.len() - 3)); // before "..."
    }

    // -- GraphQL / Viewed sync (M4, docs/design.md §16) -------------------

    #[test]
    fn viewed_state_round_trips_as_screaming_snake_case_json() {
        for (state, json) in [
            (ViewedState::Unviewed, r#""UNVIEWED""#),
            (ViewedState::Viewed, r#""VIEWED""#),
            (ViewedState::Dismissed, r#""DISMISSED""#),
        ] {
            assert_eq!(serde_json::to_string(&state).expect("serialize"), json);
            assert_eq!(
                serde_json::from_str::<ViewedState>(json).expect("deserialize"),
                state
            );
        }
    }

    #[test]
    fn graphql_response_parses_a_failing_alias_error_alongside_other_data() {
        // A trimmed-down real response: one mutation aliased `m3` failed
        // ("Filepath must be part of pull request"), `data.m3` is null, but
        // the request otherwise succeeded (HTTP 200) — the other aliases'
        // data (not reproduced here) would still be present.
        let json = r#"{
            "data": { "m0": { "clientMutationId": null }, "m3": null },
            "errors": [
                {
                    "type": "UNPROCESSABLE",
                    "path": ["m3"],
                    "message": "Filepath must be part of pull request"
                }
            ]
        }"#;
        let response: GraphqlResponse = serde_json::from_str(json).expect("parse");
        assert_eq!(response.errors.len(), 1);
        assert_eq!(response.errors[0].path, vec!["m3".to_string()]);
        assert_eq!(
            response.errors[0].message,
            "Filepath must be part of pull request"
        );
        assert_eq!(
            response.data["m0"]["clientMutationId"],
            serde_json::Value::Null
        );
    }

    #[test]
    fn graphql_error_path_stringifies_a_non_string_element() {
        // GraphQL error paths may contain integer list indices; this crate
        // never reads such a path itself, but parsing must not choke on one.
        let json = r#"{"errors":[{"message":"boom","path":["files",2,"path"]}]}"#;
        let response: GraphqlResponse = serde_json::from_str(json).expect("parse");
        assert_eq!(
            response.errors[0].path,
            vec!["files".to_string(), "2".to_string(), "path".to_string()]
        );
    }

    #[test]
    fn viewed_state_query_keeps_its_fields_apart() {
        // The regression this guards: a `\`-continued literal glued
        // `headRefOid` and `files` together into one unknown field.
        for pair in [
            "id headRefOid",
            "headRefOid\n    files(",
            "endCursor} nodes{",
        ] {
            assert!(
                PULL_REQUEST_VIEWED_STATE_QUERY.contains(pair),
                "query is missing {pair:?}: {PULL_REQUEST_VIEWED_STATE_QUERY}"
            );
        }
    }

    #[test]
    fn pull_request_viewed_state_page_parses_pagination_and_states() {
        let json = r#"{
            "id": "PR_kwDOabc123",
            "headRefOid": "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
            "files": {
                "pageInfo": { "hasNextPage": true, "endCursor": "cursor1" },
                "nodes": [
                    { "path": "a.go", "viewerViewedState": "VIEWED" },
                    { "path": "b.go", "viewerViewedState": "DISMISSED" },
                    { "path": "c.go", "viewerViewedState": "UNVIEWED" }
                ]
            }
        }"#;
        let page: PullRequestViewedStatePage = serde_json::from_str(json).expect("parse");
        assert_eq!(page.id, "PR_kwDOabc123");
        assert_eq!(
            page.head_ref_oid,
            "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
        );
        assert!(page.files.page_info.has_next_page);
        assert_eq!(page.files.page_info.end_cursor.as_deref(), Some("cursor1"));
        assert_eq!(page.files.nodes.len(), 3);
        assert_eq!(page.files.nodes[0].path, "a.go");
        assert_eq!(page.files.nodes[0].viewer_viewed_state, ViewedState::Viewed);
        assert_eq!(
            page.files.nodes[1].viewer_viewed_state,
            ViewedState::Dismissed
        );
        assert_eq!(
            page.files.nodes[2].viewer_viewed_state,
            ViewedState::Unviewed
        );
    }

    #[test]
    fn pull_request_viewed_state_page_with_no_next_page_has_no_cursor() {
        let json = r#"{
            "id": "PR_x",
            "headRefOid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "files": {
                "pageInfo": { "hasNextPage": false, "endCursor": null },
                "nodes": []
            }
        }"#;
        let page: PullRequestViewedStatePage = serde_json::from_str(json).expect("parse");
        assert!(!page.files.page_info.has_next_page);
        assert_eq!(page.files.page_info.end_cursor, None);
        assert!(page.files.nodes.is_empty());
    }

    #[test]
    fn parse_pull_request_viewed_state_page_parses_a_real_page() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data":{"repository":{"pullRequest":{
                "id": "PR_x",
                "headRefOid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "files": { "pageInfo": { "hasNextPage": false, "endCursor": null }, "nodes": [] }
            }}}}"#,
        )
        .expect("parse response");
        let page = parse_pull_request_viewed_state_page(&response).expect("parse page");
        assert_eq!(page.id, "PR_x");
    }

    #[test]
    fn parse_pull_request_viewed_state_page_404s_with_the_graphql_error_when_pull_request_is_null()
    {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{
                "data": { "repository": { "pullRequest": null } },
                "errors": [{ "path": ["repository", "pullRequest"], "message": "Could not resolve to a PullRequest with the number of 999." }]
            }"#,
        )
        .expect("parse response");
        match parse_pull_request_viewed_state_page(&response) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 404);
                assert_eq!(
                    message,
                    "Could not resolve to a PullRequest with the number of 999."
                );
            }
            other => panic!("expected Github(404), got {other:?}"),
        }
    }

    #[test]
    fn parse_pull_request_viewed_state_page_404s_with_a_generic_message_when_no_graphql_error_sent()
    {
        let response: GraphqlResponse =
            serde_json::from_str(r#"{"data":{"repository":{"pullRequest":null}}}"#)
                .expect("parse response");
        match parse_pull_request_viewed_state_page(&response) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 404);
                assert_eq!(message, "pull request not found");
            }
            other => panic!("expected Github(404), got {other:?}"),
        }
    }

    #[test]
    fn parse_pull_request_viewed_state_page_502s_when_data_is_entirely_null() {
        // A rate limit / whole-document validation failure looks nothing
        // like "the PR doesn't exist" and must not be reported as a 404.
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": null, "errors": [{ "path": [], "message": "API rate limit exceeded" }]}"#,
        )
        .expect("parse response");
        match parse_pull_request_viewed_state_page(&response) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 502);
                assert_eq!(message, "API rate limit exceeded");
            }
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    #[test]
    fn build_viewed_sync_mutations_aliases_marks_and_unmarks_with_own_variables() {
        let items = [(true, "a.go"), (false, "b.go"), (true, "c.go")];
        let request = build_viewed_sync_mutations("PR_x", &items);

        assert!(
            request
                .query
                .starts_with("mutation($pr:ID!,$p0:String!,$p1:String!,$p2:String!){")
        );
        assert!(
            request.query.contains(
                "m0:markFileAsViewed(input:{pullRequestId:$pr,path:$p0}){clientMutationId}"
            )
        );
        assert!(request.query.contains(
            "u1:unmarkFileAsViewed(input:{pullRequestId:$pr,path:$p1}){clientMutationId}"
        ));
        assert!(
            request.query.contains(
                "m2:markFileAsViewed(input:{pullRequestId:$pr,path:$p2}){clientMutationId}"
            )
        );

        assert_eq!(request.variables["pr"], serde_json::json!("PR_x"));
        assert_eq!(request.variables["p0"], serde_json::json!("a.go"));
        assert_eq!(request.variables["p1"], serde_json::json!("b.go"));
        assert_eq!(request.variables["p2"], serde_json::json!("c.go"));

        assert_eq!(request.alias_paths.get("m0"), Some(&"a.go".to_string()));
        assert_eq!(request.alias_paths.get("u1"), Some(&"b.go".to_string()));
        assert_eq!(request.alias_paths.get("m2"), Some(&"c.go".to_string()));
    }

    #[test]
    fn build_viewed_sync_mutations_over_empty_items_has_no_fields() {
        let request = build_viewed_sync_mutations("PR_x", &[]);
        assert_eq!(request.query, "mutation($pr:ID!){ }");
        assert!(request.alias_paths.is_empty());
    }

    #[test]
    fn map_mutation_errors_maps_a_known_alias_to_a_failure_and_ignores_null_success_data() {
        let mut alias_paths = HashMap::new();
        alias_paths.insert("m0".to_string(), "a.go".to_string());
        alias_paths.insert("m3".to_string(), "d.go".to_string());
        let response: GraphqlResponse = serde_json::from_str(
            r#"{
                "data": { "m0": { "clientMutationId": null }, "m3": null },
                "errors": [{ "path": ["m3"], "message": "Filepath must be part of pull request" }]
            }"#,
        )
        .expect("parse response");

        let failures = map_mutation_errors(&response, &alias_paths).expect("ok");
        assert_eq!(
            failures,
            vec![ViewedSyncFailure {
                path: "d.go".to_string(),
                message: "Filepath must be part of pull request".to_string(),
            }]
        );
    }

    #[test]
    fn map_mutation_errors_is_a_hard_failure_for_an_error_with_no_known_alias() {
        // A path-less (or unrecognized-alias) error -- a rate limit, say --
        // must not be silently dropped: `failures.is_empty()` would
        // otherwise read as "everything succeeded".
        let mut alias_paths = HashMap::new();
        alias_paths.insert("m0".to_string(), "a.go".to_string());
        let response: GraphqlResponse = serde_json::from_str(
            r#"{
                "data": { "m0": { "clientMutationId": null } },
                "errors": [{ "path": [], "message": "API rate limit exceeded" }]
            }"#,
        )
        .expect("parse response");

        match map_mutation_errors(&response, &alias_paths) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 502);
                assert_eq!(message, "API rate limit exceeded");
            }
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    #[test]
    fn map_mutation_errors_is_a_hard_failure_when_data_is_entirely_null() {
        let alias_paths = HashMap::new();
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": null, "errors": [{ "path": [], "message": "Something went wrong while executing your query" }]}"#,
        )
        .expect("parse response");

        match map_mutation_errors(&response, &alias_paths) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 502);
                assert_eq!(message, "Something went wrong while executing your query");
            }
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    #[test]
    fn map_mutation_errors_over_no_errors_at_all_is_an_empty_ok() {
        let alias_paths = HashMap::new();
        let response: GraphqlResponse =
            serde_json::from_str(r#"{"data": {"m0": {"clientMutationId": null}}}"#)
                .expect("parse response");
        assert_eq!(
            map_mutation_errors(&response, &alias_paths).expect("ok"),
            vec![]
        );
    }

    fn viewed_state(path: &str, state: ViewedState) -> FileViewedState {
        FileViewedState {
            path: path.to_string(),
            state,
        }
    }

    #[test]
    fn plan_viewed_sync_marks_locally_viewed_files_github_does_not_have_as_viewed() {
        let local: HashSet<String> = ["a.go".to_string()].into_iter().collect();
        let remote = [viewed_state("a.go", ViewedState::Unviewed)];
        let plan = plan_viewed_sync(&local, &remote);
        assert_eq!(plan.marks, vec!["a.go".to_string()]);
        assert!(plan.unmarks.is_empty());
    }

    #[test]
    fn plan_viewed_sync_treats_dismissed_the_same_as_unviewed() {
        let local: HashSet<String> = ["a.go".to_string()].into_iter().collect();
        let remote = [viewed_state("a.go", ViewedState::Dismissed)];
        let plan = plan_viewed_sync(&local, &remote);
        assert_eq!(plan.marks, vec!["a.go".to_string()]);
        assert!(plan.unmarks.is_empty());
    }

    #[test]
    fn plan_viewed_sync_unmarks_github_viewed_files_not_locally_viewed() {
        let local: HashSet<String> = HashSet::new();
        let remote = [viewed_state("a.go", ViewedState::Viewed)];
        let plan = plan_viewed_sync(&local, &remote);
        assert!(plan.marks.is_empty());
        assert_eq!(plan.unmarks, vec!["a.go".to_string()]);
    }

    #[test]
    fn plan_viewed_sync_leaves_an_already_agreeing_file_alone() {
        // `a.go` is locally viewed and already `Viewed` on GitHub: no
        // action needed for it. `b.go` is locally viewed but GitHub still
        // has it `Unviewed`: needs a mark.
        let local: HashSet<String> = ["a.go".to_string(), "b.go".to_string()]
            .into_iter()
            .collect();
        let remote = [
            viewed_state("a.go", ViewedState::Viewed),
            viewed_state("b.go", ViewedState::Unviewed),
        ];
        let plan = plan_viewed_sync(&local, &remote);
        assert_eq!(plan.marks, vec!["b.go".to_string()]);
        assert!(plan.unmarks.is_empty());
    }

    #[test]
    fn plan_viewed_sync_skips_a_local_path_absent_from_remote() {
        // A path that's locally viewed but doesn't appear in GitHub's Files
        // changed at all (for whatever reason) is never sent either way.
        let local: HashSet<String> = ["ghost.go".to_string()].into_iter().collect();
        let remote: Vec<FileViewedState> = vec![];
        let plan = plan_viewed_sync(&local, &remote);
        assert!(plan.marks.is_empty());
        assert!(plan.unmarks.is_empty());
    }

    // -- Review submission (M4 段階 2, docs/design.md §16 "レビュー送信") --

    #[test]
    fn review_decision_serializes_snake_case_and_deserializes_github_screaming_snake_case() {
        for (state, wire, github) in [
            (ReviewDecision::Approved, r#""approved""#, r#""APPROVED""#),
            (
                ReviewDecision::ChangesRequested,
                r#""changes_requested""#,
                r#""CHANGES_REQUESTED""#,
            ),
            (
                ReviewDecision::Commented,
                r#""commented""#,
                r#""COMMENTED""#,
            ),
            (ReviewDecision::Pending, r#""pending""#, r#""PENDING""#),
            (
                ReviewDecision::Dismissed,
                r#""dismissed""#,
                r#""DISMISSED""#,
            ),
        ] {
            assert_eq!(serde_json::to_string(&state).expect("serialize"), wire);
            assert_eq!(
                serde_json::from_str::<ReviewDecision>(github).expect("deserialize"),
                state
            );
        }
    }

    #[test]
    fn review_event_serializes_screaming_snake_case_and_deserializes_snake_case_body() {
        for (event, github, wire) in [
            (ReviewEvent::Approve, r#""APPROVE""#, r#""approve""#),
            (
                ReviewEvent::RequestChanges,
                r#""REQUEST_CHANGES""#,
                r#""request_changes""#,
            ),
            (ReviewEvent::Comment, r#""COMMENT""#, r#""comment""#),
        ] {
            assert_eq!(serde_json::to_string(&event).expect("serialize"), github);
            assert_eq!(
                serde_json::from_str::<ReviewEvent>(wire).expect("deserialize"),
                event
            );
        }
    }

    #[test]
    fn review_state_query_keeps_its_fields_apart() {
        // Same regression `viewed_state_query_keeps_its_fields_apart` guards
        // against: a `\`-continued literal would glue adjacent fields
        // together into one unknown field name.
        for pair in [
            "viewer { login }",
            "id headRefOid author",
            "viewerLatestReview { state commit { oid } }",
            "latestOpinionatedReviews(first: 100){ nodes { state author { login } } }",
            "reviews(states:[PENDING], first:1)",
        ] {
            assert!(
                PULL_REQUEST_REVIEW_STATE_QUERY.contains(pair),
                "query is missing {pair:?}: {PULL_REQUEST_REVIEW_STATE_QUERY}"
            );
        }
    }

    #[test]
    fn parse_review_state_response_parses_a_full_response() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data":{"viewer":{"login":"reviewer"},"repository":{"pullRequest":{
                "id": "PR_x",
                "headRefOid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "author": {"login": "author"},
                "viewerLatestReview": {"state": "APPROVED", "commit": {"oid": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}},
                "latestOpinionatedReviews": {"nodes": [{"state": "APPROVED", "author": {"login": "reviewer"}}]},
                "reviews": {"nodes": [{"id": "PRR_1", "comments": {"totalCount": 3}}]}
            }}}}"#,
        )
        .expect("parse response");
        let (viewer, pr) = parse_review_state_response(&response).expect("parse pr");
        assert_eq!(viewer, "reviewer");
        assert_eq!(pr.id, "PR_x");
        assert_eq!(pr.author.expect("author").login, "author");
        let latest = pr.viewer_latest_review.as_ref().expect("latest review");
        assert_eq!(latest.state, ReviewDecision::Approved);
        assert_eq!(
            latest.commit.as_ref().expect("commit").oid,
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        );
        assert_eq!(pr.reviews.nodes.len(), 1);
        assert_eq!(pr.reviews.nodes[0].id, "PRR_1");
        assert_eq!(pr.reviews.nodes[0].comments.total_count, 3);
        assert_eq!(pr.latest_opinionated_reviews.nodes.len(), 1);
        assert_eq!(
            pr.latest_opinionated_reviews.nodes[0].state,
            ReviewDecision::Approved
        );
        assert_eq!(
            pr.latest_opinionated_reviews.nodes[0]
                .author
                .as_ref()
                .expect("author")
                .login,
            "reviewer"
        );
    }

    // -- viewer's review-state badge (Issue #80, docs/github-api.md §4) --

    fn opinionated(login: &str, state: ReviewDecision) -> ReviewStateOpinionatedNode {
        ReviewStateOpinionatedNode {
            state,
            author: Some(ReviewStateAuthor {
                login: login.to_string(),
            }),
        }
    }

    #[test]
    fn viewer_review_badge_uses_the_viewers_own_opinionated_node() {
        // The whole point of Issue #80: Approve then Comment must still show
        // Approved, because `latestOpinionatedReviews` only advances on an
        // opinionated review — a later plain Comment doesn't touch it.
        let nodes = [opinionated("reviewer", ReviewDecision::Approved)];
        assert_eq!(
            viewer_review_badge("reviewer", &nodes, Some(ReviewDecision::Commented)),
            Some(ReviewDecision::Approved)
        );
    }

    #[test]
    fn viewer_review_badge_change_requested_also_survives_a_later_comment() {
        let nodes = [opinionated("reviewer", ReviewDecision::ChangesRequested)];
        assert_eq!(
            viewer_review_badge("reviewer", &nodes, Some(ReviewDecision::Commented)),
            Some(ReviewDecision::ChangesRequested)
        );
    }

    #[test]
    fn viewer_review_badge_falls_back_to_commented_with_no_opinionated_node() {
        // No node for the viewer in `latestOpinionatedReviews`, but
        // `viewerLatestReview` exists (a plain Comment and nothing else).
        let nodes: [ReviewStateOpinionatedNode; 0] = [];
        assert_eq!(
            viewer_review_badge("reviewer", &nodes, Some(ReviewDecision::Commented)),
            Some(ReviewDecision::Commented)
        );
    }

    #[test]
    fn viewer_review_badge_falls_back_to_the_latest_review_state_when_opinionated_but_uncaptured() {
        // The viewer's own opinionated node fell past
        // `latestOpinionatedReviews`'s page cut (or some other edge case) —
        // `viewerLatestReview` still reports it directly, and that's a
        // better answer than `None`.
        let nodes: [ReviewStateOpinionatedNode; 0] = [];
        assert_eq!(
            viewer_review_badge("reviewer", &nodes, Some(ReviewDecision::Approved)),
            Some(ReviewDecision::Approved)
        );
    }

    #[test]
    fn viewer_review_badge_is_none_for_a_dismissed_latest_review() {
        // The bug this fix addresses: dismissing a review drops its author
        // from `latestOpinionatedReviews` entirely, while
        // `viewerLatestReview` still reports it with `state: DISMISSED`
        // (verified against the real API 2026-09-22, docs/github-api.md
        // §4). The old `bool` "a latest review exists" signature mapped
        // this to `Commented`, a review the viewer never left.
        let nodes: [ReviewStateOpinionatedNode; 0] = [];
        assert_eq!(
            viewer_review_badge("reviewer", &nodes, Some(ReviewDecision::Dismissed)),
            None
        );
    }

    #[test]
    fn viewer_review_badge_is_none_for_a_pending_latest_review() {
        let nodes: [ReviewStateOpinionatedNode; 0] = [];
        assert_eq!(
            viewer_review_badge("reviewer", &nodes, Some(ReviewDecision::Pending)),
            None
        );
    }

    #[test]
    fn viewer_review_badge_ignores_another_authors_opinionated_node() {
        // Someone else approved; the viewer never reviewed at all.
        let nodes = [opinionated("someone-else", ReviewDecision::Approved)];
        assert_eq!(viewer_review_badge("reviewer", &nodes, None), None);
    }

    #[test]
    fn viewer_review_badge_is_none_when_the_viewer_never_reviewed() {
        let nodes: [ReviewStateOpinionatedNode; 0] = [];
        assert_eq!(viewer_review_badge("reviewer", &nodes, None), None);
    }

    #[test]
    fn viewer_review_badge_skips_a_deleted_account_node() {
        // `author: None` (deleted GitHub account, same treatment as
        // `ReviewStatePullRequest::author`) never matches the viewer.
        let nodes = [ReviewStateOpinionatedNode {
            state: ReviewDecision::Approved,
            author: None,
        }];
        assert_eq!(viewer_review_badge("reviewer", &nodes, None), None);
    }

    #[test]
    fn parse_review_state_response_404s_when_pull_request_is_null() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{
                "data": {"viewer": {"login": "reviewer"}, "repository": {"pullRequest": null}},
                "errors": [{"path": ["repository", "pullRequest"], "message": "Could not resolve to a PullRequest with the number of 999."}]
            }"#,
        )
        .expect("parse response");
        match parse_review_state_response(&response) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 404);
                assert_eq!(
                    message,
                    "Could not resolve to a PullRequest with the number of 999."
                );
            }
            other => panic!("expected Github(404), got {other:?}"),
        }
    }

    #[test]
    fn parse_review_state_response_502s_when_data_is_entirely_null() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": null, "errors": [{ "path": [], "message": "API rate limit exceeded" }]}"#,
        )
        .expect("parse response");
        match parse_review_state_response(&response) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 502);
                assert_eq!(message, "API rate limit exceeded");
            }
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    #[test]
    fn parse_review_mutation_response_parses_a_successful_review() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addPullRequestReview": {"pullRequestReview": {
                "id": "PRR_1", "state": "APPROVED", "url": "https://github.com/o/r/pull/1#pullrequestreview-1"
            }}}}"#,
        )
        .expect("parse response");
        let submitted =
            parse_review_mutation_response(&response, "addPullRequestReview").expect("ok");
        assert_eq!(submitted.node_id, "PRR_1");
        assert_eq!(submitted.state, ReviewDecision::Approved);
        assert_eq!(
            submitted.url,
            "https://github.com/o/r/pull/1#pullrequestreview-1"
        );
        assert_eq!(submitted.submitted_at, None);
    }

    #[test]
    fn parse_review_mutation_response_reads_submitted_at() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"submitPullRequestReview": {"pullRequestReview": {
                "id": "PRR_3", "state": "APPROVED", "url": "https://github.com/o/r/pull/1#pullrequestreview-3",
                "submittedAt": "2026-10-15T01:02:03Z"
            }}}}"#,
        )
        .expect("parse response");
        let submitted =
            parse_review_mutation_response(&response, "submitPullRequestReview").expect("ok");
        assert_eq!(
            submitted.submitted_at.as_deref(),
            Some("2026-10-15T01:02:03Z")
        );
        // An explicit null (a pending review) is the same as absent.
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addPullRequestReview": {"pullRequestReview": {
                "id": "PRR_4", "state": "PENDING", "url": "u", "submittedAt": null
            }}}}"#,
        )
        .expect("parse response");
        let pending =
            parse_review_mutation_response(&response, "addPullRequestReview").expect("ok");
        assert_eq!(pending.submitted_at, None);
    }

    #[test]
    fn parse_review_mutation_response_maps_a_github_error_to_422_with_the_message_verbatim() {
        // "Review Can not approve your own pull request" verified against
        // the real API 2026-09-20 (docs/design.md §16 "レビュー送信") — this
        // is the exact message the UI must show unparaphrased.
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addPullRequestReview": null}, "errors": [{"path": ["addPullRequestReview"], "message": "Review Can not approve your own pull request"}]}"#,
        )
        .expect("parse response");
        match parse_review_mutation_response(&response, "addPullRequestReview") {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 422);
                assert_eq!(message, "Review Can not approve your own pull request");
            }
            other => panic!("expected Github(422), got {other:?}"),
        }
    }

    #[test]
    fn parse_review_mutation_response_trusts_the_review_node_over_a_stray_error() {
        // Seen on the real API 2026-09-21: the review was created (and shows
        // on the PR) while `errors[]` carried "An internal error occurred,
        // please try again." — reporting that as a failure invites a second,
        // duplicate submission.
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addPullRequestReview": {"pullRequestReview": {
                "id": "PRR_2", "state": "COMMENTED", "url": "https://github.com/o/r/pull/1#pullrequestreview-2"
            }}}, "errors": [{"path": ["addPullRequestReview", "pullRequestReview", "url"], "message": "An internal error occurred, please try again."}]}"#,
        )
        .expect("parse response");
        let submitted =
            parse_review_mutation_response(&response, "addPullRequestReview").expect("posted");
        assert_eq!(submitted.node_id, "PRR_2");
        assert_eq!(submitted.state, ReviewDecision::Commented);
    }

    #[test]
    fn build_add_review_input_omits_an_empty_body() {
        let sha: Sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            .parse()
            .expect("sha");
        let input = build_add_review_input("PR_x", ReviewEvent::Approve, "", &sha);
        let obj = input.as_object().expect("object");
        assert_eq!(obj.get("pullRequestId"), Some(&serde_json::json!("PR_x")));
        assert_eq!(obj.get("event"), Some(&serde_json::json!("APPROVE")));
        assert_eq!(
            obj.get("commitOID"),
            Some(&serde_json::json!(
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            ))
        );
        assert!(
            !obj.contains_key("body"),
            "empty body must be omitted: {obj:?}"
        );
    }

    #[test]
    fn build_add_review_input_includes_a_non_empty_body() {
        let sha: Sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            .parse()
            .expect("sha");
        let input = build_add_review_input("PR_x", ReviewEvent::RequestChanges, "fix this", &sha);
        let obj = input.as_object().expect("object");
        assert_eq!(obj.get("body"), Some(&serde_json::json!("fix this")));
    }

    #[test]
    fn build_submit_review_input_omits_an_empty_body() {
        let input = build_submit_review_input("PRR_1", ReviewEvent::Comment, "");
        let obj = input.as_object().expect("object");
        assert_eq!(
            obj.get("pullRequestReviewId"),
            Some(&serde_json::json!("PRR_1"))
        );
        assert_eq!(obj.get("event"), Some(&serde_json::json!("COMMENT")));
        assert!(
            !obj.contains_key("body"),
            "empty body must be omitted: {obj:?}"
        );
    }

    #[test]
    fn build_submit_review_input_includes_a_non_empty_body() {
        let input = build_submit_review_input("PRR_1", ReviewEvent::Comment, "looks good");
        let obj = input.as_object().expect("object");
        assert_eq!(obj.get("body"), Some(&serde_json::json!("looks good")));
    }

    // -- Line comments (M4 段階 3, docs/design.md §16 "行コメント") --------

    #[test]
    fn diff_side_round_trips_as_lowercase_on_our_own_wire() {
        for (side, json) in [
            (DiffSide::Left, r#""left""#),
            (DiffSide::Right, r#""right""#),
        ] {
            assert_eq!(serde_json::to_string(&side).expect("serialize"), json);
            assert_eq!(
                serde_json::from_str::<DiffSide>(json).expect("deserialize"),
                side
            );
        }
    }

    #[test]
    fn diff_side_maps_to_and_from_githubs_screaming_snake_case() {
        assert_eq!(diff_side_to_graphql(DiffSide::Left), "LEFT");
        assert_eq!(diff_side_to_graphql(DiffSide::Right), "RIGHT");
        assert_eq!(parse_diff_side("LEFT").expect("left"), DiffSide::Left);
        assert_eq!(parse_diff_side("RIGHT").expect("right"), DiffSide::Right);
    }

    #[test]
    fn parse_diff_side_502s_on_an_unknown_value() {
        match parse_diff_side("SIDEWAYS") {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 502);
                assert!(message.contains("SIDEWAYS"), "message was: {message:?}");
            }
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    #[test]
    fn pending_comments_query_keeps_its_fields_apart() {
        // Same regression `viewed_state_query_keeps_its_fields_apart` and
        // `review_state_query_keeps_its_fields_apart` guard against.
        for pair in [
            "id headRefOid",
            "reviews(states:[PENDING], first:1)",
            "startLine outdated subjectType body replyTo",
            "reviewThreads(first:100, after:$threadsAfter)",
            "nodes { diffSide subjectType comments(first:100)",
        ] {
            assert!(
                PULL_REQUEST_PENDING_COMMENTS_QUERY.contains(pair),
                "query is missing {pair:?}: {PULL_REQUEST_PENDING_COMMENTS_QUERY}"
            );
        }
    }

    /// Builds a `LINE`-subject raw comment — every existing test case.
    /// `outdated` is a separate parameter (not derived from `line.is_none()`):
    /// a `LEFT`-side outdated comment keeps its `line` (§8), so the two are
    /// independent — see `assemble_pending_comments_keeps_line_for_an_outdated_left_side_comment`.
    fn raw_pending_comment(
        id: &str,
        path: &str,
        line: Option<u32>,
        original_line: u32,
        outdated: bool,
    ) -> RawPendingComment {
        RawPendingComment {
            id: id.to_string(),
            path: path.to_string(),
            line,
            original_line: Some(original_line),
            start_line: None,
            outdated,
            subject_type: "LINE".to_string(),
            body: "a comment".to_string(),
            reply_to: None,
        }
    }

    /// A file-level comment (`subjectType: FILE`, GitHub Web's "Comment on
    /// this file") — no line position at all.
    fn raw_file_comment(id: &str, path: &str) -> RawPendingComment {
        RawPendingComment {
            id: id.to_string(),
            path: path.to_string(),
            line: None,
            original_line: None,
            start_line: None,
            outdated: false,
            subject_type: "FILE".to_string(),
            body: "a file comment".to_string(),
            reply_to: None,
        }
    }

    fn raw_thread(diff_side: &str, comment_ids: &[&str]) -> RawReviewThread {
        RawReviewThread {
            diff_side: diff_side.to_string(),
            subject_type: "LINE".to_string(),
            comments: RawThreadCommentsConnection {
                nodes: comment_ids
                    .iter()
                    .map(|id| RawThreadComment { id: id.to_string() })
                    .collect(),
            },
        }
    }

    #[test]
    fn assemble_pending_comments_takes_side_from_the_owning_thread() {
        let comments = vec![raw_pending_comment("PRRC_1", "a.go", Some(7), 7, false)];
        let threads = [raw_thread("LEFT", &["PRRC_1"])];
        let result = assemble_pending_comments(comments, &threads).expect("assemble");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].id, "PRRC_1");
        assert_eq!(result[0].side, Some(DiffSide::Left));
        assert_eq!(result[0].line, Some(7));
        assert!(!result[0].reply);
    }

    #[test]
    fn assemble_pending_comments_finds_a_reply_by_id_even_though_its_not_the_threads_first_comment()
    {
        let mut reply = raw_pending_comment("PRRC_reply", "a.go", Some(7), 7, false);
        reply.reply_to = Some(serde_json::json!({ "id": "PRRC_other" }));
        let threads = [raw_thread("RIGHT", &["PRRC_other", "PRRC_reply"])];

        let result = assemble_pending_comments(vec![reply], &threads).expect("assemble");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].id, "PRRC_reply");
        assert_eq!(result[0].side, Some(DiffSide::Right));
        assert!(result[0].reply);
    }

    #[test]
    fn assemble_pending_comments_skips_a_comment_with_no_matching_thread() {
        let comments = vec![
            raw_pending_comment("PRRC_1", "a.go", Some(7), 7, false),
            raw_pending_comment("PRRC_orphan", "b.go", Some(3), 3, false),
        ];
        let threads = [raw_thread("LEFT", &["PRRC_1"])];
        let result = assemble_pending_comments(comments, &threads).expect("assemble");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].id, "PRRC_1");
    }

    #[test]
    fn assemble_pending_comments_sorts_by_path_then_line_then_id() {
        let comments = vec![
            raw_pending_comment("PRRC_z", "b.go", Some(1), 1, false),
            raw_pending_comment("PRRC_b", "a.go", Some(20), 20, false),
            raw_pending_comment("PRRC_a", "a.go", Some(5), 5, false),
        ];
        let threads = [raw_thread("RIGHT", &["PRRC_z", "PRRC_b", "PRRC_a"])];
        let result = assemble_pending_comments(comments, &threads).expect("assemble");
        let ids: Vec<&str> = result.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, vec!["PRRC_a", "PRRC_b", "PRRC_z"]);
    }

    #[test]
    fn assemble_pending_comments_uses_original_line_to_sort_an_outdated_right_side_comment() {
        // `line` is `None` for an outdated RIGHT-side comment (§8) — sorting
        // must fall back to `original_line`, not treat it as "line 0".
        let comments = vec![
            raw_pending_comment("PRRC_outdated", "a.go", None, 50, true),
            raw_pending_comment("PRRC_fresh", "a.go", Some(10), 10, false),
        ];
        let threads = [raw_thread("RIGHT", &["PRRC_outdated", "PRRC_fresh"])];
        let result = assemble_pending_comments(comments, &threads).expect("assemble");
        let ids: Vec<&str> = result.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, vec!["PRRC_fresh", "PRRC_outdated"]);
    }

    #[test]
    fn assemble_pending_comments_keeps_line_for_an_outdated_left_side_comment() {
        // §8: a LEFT-side comment keeps its `line` even once `outdated` —
        // only the RIGHT side goes to `line: null`. The criterion for
        // staleness is `outdated`, never `line == null` (which only ever
        // happens on the RIGHT side anyway).
        let comments = vec![raw_pending_comment("PRRC_1", "a.go", Some(11), 11, true)];
        let threads = [raw_thread("LEFT", &["PRRC_1"])];
        let result = assemble_pending_comments(comments, &threads).expect("assemble");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].line, Some(11));
        assert!(result[0].outdated);
    }

    #[test]
    fn assemble_pending_comments_reads_a_file_level_comment_with_no_position() {
        let comments = vec![
            raw_file_comment("PRRC_file", "a.go"),
            raw_pending_comment("PRRC_line", "a.go", Some(3), 3, false),
        ];
        // GitHub's thread for a FILE comment says `diffSide: RIGHT`, which
        // must not leak into the comment's `side`.
        let threads = [raw_thread("RIGHT", &["PRRC_file", "PRRC_line"])];
        let result = assemble_pending_comments(comments, &threads).expect("assemble");
        assert_eq!(result.len(), 2);
        let file = &result[0];
        assert_eq!(file.id, "PRRC_file");
        assert_eq!(file.subject, CommentSubject::File);
        assert_eq!(file.side, None);
        assert_eq!(file.line, None);
        assert_eq!(file.start_line, None);
        assert_eq!(file.original_line, None);
        assert_eq!(result[1].id, "PRRC_line");
        assert_eq!(result[1].subject, CommentSubject::Line);
        assert_eq!(result[1].side, Some(DiffSide::Right));
    }

    #[test]
    fn assemble_pending_comments_keeps_file_comments_in_the_returned_order() {
        // Ids whose string order is the reverse of the returned (created) order.
        let comments = vec![
            raw_file_comment("PRRC_z", "a.go"),
            raw_file_comment("PRRC_a", "a.go"),
            raw_pending_comment("PRRC_line", "a.go", Some(3), 3, false),
        ];
        let threads = [raw_thread("RIGHT", &["PRRC_line"])];
        let result = assemble_pending_comments(comments, &threads).expect("assemble");
        let ids: Vec<&str> = result.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["PRRC_z", "PRRC_a", "PRRC_line"]);
    }

    #[test]
    fn assemble_pending_comments_reads_a_file_comment_even_without_a_matching_thread() {
        let result = assemble_pending_comments(vec![raw_file_comment("PRRC_file", "a.go")], &[])
            .expect("assemble");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].subject, CommentSubject::File);
    }

    #[test]
    fn assemble_pending_comments_does_not_read_a_file_threads_diff_side() {
        // A FILE thread's `diffSide` is meaningless; even an unparsable one
        // must not fail the read.
        let mut file_thread = raw_thread("BOGUS", &["PRRC_file"]);
        file_thread.subject_type = "FILE".to_string();
        let line_thread = raw_thread("LEFT", &["PRRC_line"]);
        let comments = vec![
            raw_file_comment("PRRC_file", "a.go"),
            raw_pending_comment("PRRC_line", "a.go", Some(3), 3, false),
        ];
        let result =
            assemble_pending_comments(comments, &[file_thread, line_thread]).expect("assemble");
        assert_eq!(result.len(), 2);
        assert_eq!(result[1].side, Some(DiffSide::Left));
    }

    #[test]
    fn assemble_pending_comments_sorts_file_comments_first_within_a_path() {
        let comments = vec![
            raw_pending_comment("PRRC_b_line", "b.go", Some(1), 1, false),
            raw_pending_comment("PRRC_a_line", "a.go", Some(1), 1, false),
            raw_file_comment("PRRC_a_file2", "a.go"),
            raw_file_comment("PRRC_a_file1", "a.go"),
            raw_file_comment("PRRC_b_file", "b.go"),
        ];
        let threads = [raw_thread(
            "RIGHT",
            &[
                "PRRC_b_line",
                "PRRC_a_line",
                "PRRC_a_file2",
                "PRRC_a_file1",
                "PRRC_b_file",
            ],
        )];
        let result = assemble_pending_comments(comments, &threads).expect("assemble");
        let ids: Vec<&str> = result.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(
            ids,
            [
                // File comments keep the returned order, not the id order.
                "PRRC_a_file2",
                "PRRC_a_file1",
                "PRRC_a_line",
                "PRRC_b_file",
                "PRRC_b_line"
            ]
        );
    }

    #[test]
    fn parse_pending_comments_page_parses_a_full_page_with_a_pending_review() {
        // Also covers a Web-created multi-line comment (`startLine` non-null)
        // and a reply (`replyTo` non-null) round-tripping through serde.
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data":{"repository":{"pullRequest":{
                "id": "PR_x",
                "headRefOid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "reviews": {"nodes": [{"comments": {
                    "pageInfo": {"hasNextPage": false, "endCursor": null},
                    "nodes": [
                        {"id": "PRRC_1", "path": "a.go", "line": 24, "originalLine": 23,
                         "startLine": 23, "outdated": false, "subjectType": "LINE",
                         "body": "hi", "replyTo": null},
                        {"id": "PRRC_2", "path": "a.go", "line": 7, "originalLine": 7,
                         "startLine": null, "outdated": false, "subjectType": "LINE",
                         "body": "a reply", "replyTo": {"id": "PRRC_other"}}
                    ]
                }}]},
                "reviewThreads": {"pageInfo": {"hasNextPage": false, "endCursor": null}, "nodes": [
                    {"diffSide": "RIGHT", "subjectType": "LINE", "comments": {"nodes": [{"id": "PRRC_1"}]}},
                    {"diffSide": "RIGHT", "subjectType": "LINE", "comments": {"nodes": [{"id": "PRRC_other"}, {"id": "PRRC_2"}]}}
                ]}
            }}}}"#,
        )
        .expect("parse response");
        let page = parse_pending_comments_page(&response).expect("parse page");
        assert_eq!(page.id, "PR_x");
        assert_eq!(page.reviews.nodes.len(), 1);
        assert_eq!(page.reviews.nodes[0].comments.nodes.len(), 2);
        assert_eq!(page.reviews.nodes[0].comments.nodes[0].start_line, Some(23));
        assert_eq!(
            page.reviews.nodes[0].comments.nodes[1].reply_to,
            Some(serde_json::json!({ "id": "PRRC_other" }))
        );
        assert_eq!(page.review_threads.nodes.len(), 2);
        assert_eq!(page.review_threads.nodes[0].diff_side, "RIGHT");

        // And through the full join: the multi-line comment carries its
        // `start_line`, the reply is flagged `reply: true`.
        let comments = assemble_pending_comments(
            page.reviews
                .nodes
                .into_iter()
                .next()
                .unwrap()
                .comments
                .nodes,
            &page.review_threads.nodes,
        )
        .expect("assemble");
        let multi = comments.iter().find(|c| c.id == "PRRC_1").expect("PRRC_1");
        assert_eq!(multi.start_line, Some(23));
        assert!(!multi.reply);
        let reply = comments.iter().find(|c| c.id == "PRRC_2").expect("PRRC_2");
        assert!(reply.reply);
    }

    #[test]
    fn parse_pending_comments_page_reads_a_file_level_comment_alongside_line_comments() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data":{"repository":{"pullRequest":{
                "id": "PR_x",
                "headRefOid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "reviews": {"nodes": [{"comments": {
                    "pageInfo": {"hasNextPage": false, "endCursor": null},
                    "nodes": [
                        {"id": "PRRC_file", "path": "a.go", "line": null, "originalLine": null,
                         "startLine": null, "outdated": false, "subjectType": "FILE",
                         "body": "file comment", "replyTo": null},
                        {"id": "PRRC_line", "path": "a.go", "line": 3, "originalLine": 3,
                         "startLine": null, "outdated": false, "subjectType": "LINE",
                         "body": "line comment", "replyTo": null}
                    ]
                }}]},
                "reviewThreads": {"pageInfo": {"hasNextPage": false, "endCursor": null}, "nodes": [
                    {"diffSide": "RIGHT", "subjectType": "LINE", "comments": {"nodes": [{"id": "PRRC_line"}]}}
                ]}
            }}}}"#,
        )
        .expect("parse response");
        let page = parse_pending_comments_page(&response).expect("parse page");
        let review = page.reviews.nodes.into_iter().next().expect("review");
        let comments = assemble_pending_comments(review.comments.nodes, &page.review_threads.nodes)
            .expect("assemble");
        assert_eq!(comments.len(), 2);
        assert_eq!(comments[0].id, "PRRC_file");
        assert_eq!(comments[0].subject, CommentSubject::File);
        assert_eq!(comments[0].original_line, None);
        assert_eq!(comments[1].id, "PRRC_line");
        assert_eq!(comments[1].subject, CommentSubject::Line);
    }

    #[test]
    fn parse_pending_comments_page_with_no_pending_review_has_an_empty_reviews_list() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data":{"repository":{"pullRequest":{
                "id": "PR_x",
                "headRefOid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "reviews": {"nodes": []},
                "reviewThreads": {"pageInfo": {"hasNextPage": false, "endCursor": null}, "nodes": []}
            }}}}"#,
        )
        .expect("parse response");
        let page = parse_pending_comments_page(&response).expect("parse page");
        assert!(page.reviews.nodes.is_empty());
    }

    #[test]
    fn parse_pending_comments_page_404s_when_pull_request_is_null() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{
                "data": {"repository": {"pullRequest": null}},
                "errors": [{"path": ["repository", "pullRequest"], "message": "Could not resolve to a PullRequest with the number of 999."}]
            }"#,
        )
        .expect("parse response");
        match parse_pending_comments_page(&response) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 404);
                assert_eq!(
                    message,
                    "Could not resolve to a PullRequest with the number of 999."
                );
            }
            other => panic!("expected Github(404), got {other:?}"),
        }
    }

    #[test]
    fn parse_pending_comments_page_502s_when_data_is_entirely_null() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": null, "errors": [{ "path": [], "message": "API rate limit exceeded" }]}"#,
        )
        .expect("parse response");
        match parse_pending_comments_page(&response) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 502);
                assert_eq!(message, "API rate limit exceeded");
            }
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    #[test]
    fn next_cursor_stops_when_has_next_page_is_true_but_end_cursor_is_missing() {
        let info = PageInfo {
            has_next_page: true,
            end_cursor: None,
        };
        assert_eq!(next_cursor(info), None);
    }

    #[test]
    fn next_cursor_advances_when_there_is_another_page() {
        let info = PageInfo {
            has_next_page: true,
            end_cursor: Some("cursor1".to_string()),
        };
        assert_eq!(next_cursor(info), Some("cursor1".to_string()));
    }

    fn reviews_page(
        has_next_page: bool,
        end_cursor: Option<&str>,
        ids: &[&str],
    ) -> PendingReviewsConnection {
        PendingReviewsConnection {
            nodes: vec![PendingReviewNode {
                comments: PendingReviewCommentsConnection {
                    page_info: PageInfo {
                        has_next_page,
                        end_cursor: end_cursor.map(|s| s.to_string()),
                    },
                    nodes: ids
                        .iter()
                        .enumerate()
                        .map(|(i, id)| {
                            raw_pending_comment(id, "a.go", Some(i as u32), i as u32, false)
                        })
                        .collect(),
                },
            }],
        }
    }

    fn threads_page(
        has_next_page: bool,
        end_cursor: Option<&str>,
        ids: &[&str],
    ) -> ReviewThreadsConnection {
        ReviewThreadsConnection {
            page_info: PageInfo {
                has_next_page,
                end_cursor: end_cursor.map(|s| s.to_string()),
            },
            nodes: vec![raw_thread("RIGHT", ids)],
        }
    }

    // -- merge_comments_page / merge_threads_page (page-merge step of
    // `pull_request_pending_comments_at`'s pagination) --------------------

    #[test]
    fn merge_comments_page_appends_and_hands_off_the_cursor_across_two_pages() {
        let mut comments = Vec::new();

        let cursor =
            merge_comments_page(&mut comments, reviews_page(true, Some("c1"), &["PRRC_1"]));
        assert_eq!(cursor, Some("c1".to_string()));
        assert_eq!(comments.len(), 1);

        let cursor = merge_comments_page(&mut comments, reviews_page(false, None, &["PRRC_2"]));
        assert_eq!(cursor, None);
        assert_eq!(comments.len(), 2);
        assert_eq!(comments[1].id, "PRRC_2");
    }

    #[test]
    fn merge_comments_page_stops_cleanly_when_the_pending_review_is_gone() {
        // Mid-pagination (not the first page): the review vanished — a race
        // with a submit or a delete-of-the-last-comment elsewhere. Merging
        // stops (returns `None`) and leaves whatever was already gathered
        // untouched, rather than erroring or resetting to empty.
        let mut comments = vec![raw_pending_comment("PRRC_1", "a.go", Some(1), 1, false)];
        let empty = PendingReviewsConnection { nodes: vec![] };
        let cursor = merge_comments_page(&mut comments, empty);
        assert_eq!(cursor, None);
        assert_eq!(comments.len(), 1, "earlier page's comment must survive");
    }

    #[test]
    fn merge_threads_page_appends_and_hands_off_the_cursor_across_two_pages() {
        let mut threads = Vec::new();

        let cursor = merge_threads_page(&mut threads, threads_page(true, Some("t1"), &["PRRC_1"]));
        assert_eq!(cursor, Some("t1".to_string()));
        assert_eq!(threads.len(), 1);

        let cursor = merge_threads_page(&mut threads, threads_page(false, None, &["PRRC_2"]));
        assert_eq!(cursor, None);
        assert_eq!(threads.len(), 2);
    }

    #[test]
    fn pending_comments_pagination_hands_off_cursors_and_terminates_across_two_pages_each() {
        // Drives both merge functions the same way `pull_request_pending_comments_at`'s
        // own loop does, across two pages for EACH connection, to check the
        // cursor handoff terminates cleanly (no network involved).
        let mut comments = Vec::new();
        let mut threads = Vec::new();

        let comments_after =
            merge_comments_page(&mut comments, reviews_page(true, Some("c1"), &["PRRC_1"]));
        let threads_after =
            merge_threads_page(&mut threads, threads_page(true, Some("t1"), &["PRRC_1"]));
        assert_eq!(comments_after, Some("c1".to_string()));
        assert_eq!(threads_after, Some("t1".to_string()));

        let comments_after =
            merge_comments_page(&mut comments, reviews_page(false, None, &["PRRC_2"]));
        let threads_after =
            merge_threads_page(&mut threads, threads_page(false, None, &["PRRC_2"]));
        assert_eq!(comments_after, None);
        assert_eq!(threads_after, None);

        assert_eq!(comments.len(), 2);
        assert_eq!(threads.len(), 2);
    }

    #[test]
    fn build_add_comment_input_sends_an_empty_body_as_is() {
        // Unlike `build_add_review_input`, an empty comment body is never
        // omitted — GitHub itself accepts it (§8); serpiff's own 400 for
        // an empty body happens before this is ever called.
        let input = build_add_comment_input(
            "PR_x",
            "a.go",
            CommentTarget::Line {
                side: DiffSide::Left,
                line: 7,
                start_line: None,
            },
            "",
        );
        let obj = input.as_object().expect("object");
        assert_eq!(obj.get("pullRequestId"), Some(&serde_json::json!("PR_x")));
        assert_eq!(obj.get("path"), Some(&serde_json::json!("a.go")));
        assert_eq!(obj.get("line"), Some(&serde_json::json!(7)));
        assert_eq!(obj.get("side"), Some(&serde_json::json!("LEFT")));
        assert_eq!(obj.get("body"), Some(&serde_json::json!("")));
        assert!(obj.get("startLine").is_none());
        assert!(obj.get("startSide").is_none());
    }

    #[test]
    fn build_add_comment_input_sends_start_line_and_start_side_on_the_same_side() {
        let input = build_add_comment_input(
            "PR_x",
            "a.go",
            CommentTarget::Line {
                side: DiffSide::Right,
                line: 24,
                start_line: Some(23),
            },
            "hi",
        );
        let obj = input.as_object().expect("object");
        assert_eq!(obj.get("line"), Some(&serde_json::json!(24)));
        assert_eq!(obj.get("side"), Some(&serde_json::json!("RIGHT")));
        assert_eq!(obj.get("startLine"), Some(&serde_json::json!(23)));
        assert_eq!(obj.get("startSide"), Some(&serde_json::json!("RIGHT")));
    }

    #[test]
    fn parse_pull_request_title_body_response_reads_both_and_tolerates_a_null_body() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data":{"repository":{"pullRequest":{"title":"T","body":"B\nC"}}}}"#,
        )
        .expect("parse");
        assert_eq!(
            parse_pull_request_title_body_response(&response).expect("ok"),
            ("T".to_string(), "B\nC".to_string())
        );
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data":{"repository":{"pullRequest":{"title":"T","body":null}}}}"#,
        )
        .expect("parse");
        assert_eq!(
            parse_pull_request_title_body_response(&response)
                .expect("ok")
                .1,
            ""
        );
        let response: GraphqlResponse =
            serde_json::from_str(r#"{"data":{"repository":{"pullRequest":null}}}"#).expect("parse");
        match parse_pull_request_title_body_response(&response) {
            Err(Error::Github { status, .. }) => assert_eq!(status, 404),
            other => panic!("expected Github(404), got {other:?}"),
        }
    }

    #[test]
    fn parse_add_comment_response_builds_a_pending_comment_from_the_thread() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addPullRequestReviewThread": {"thread": {
                "path": "a.go", "diffSide": "RIGHT",
                "comments": {"nodes": [{"id": "PRRC_new", "line": 7, "originalLine": 7,
                                          "startLine": null, "outdated": false, "subjectType": "LINE",
                                          "body": "hi", "replyTo": null}]}
            }}}}"#,
        )
        .expect("parse response");
        let comment = parse_add_comment_response(&response, CommentSubject::Line).expect("ok");
        assert_eq!(comment.id, "PRRC_new");
        assert_eq!(comment.path, "a.go");
        assert_eq!(comment.side, Some(DiffSide::Right));
        assert_eq!(comment.line, Some(7));
        assert!(!comment.reply);
    }

    #[test]
    fn build_add_comment_input_for_a_file_sends_subject_type_and_no_position() {
        let input = build_add_comment_input("PR_x", "a.go", CommentTarget::File, "hi");
        assert_eq!(
            input,
            serde_json::json!({
                "pullRequestId": "PR_x",
                "path": "a.go",
                "subjectType": "FILE",
                "body": "hi",
            })
        );
    }

    #[test]
    fn parse_add_comment_response_builds_a_file_comment_ignoring_the_threads_side() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data":{"addPullRequestReviewThread":{"thread":{
                "path": "a.go", "diffSide": "RIGHT",
                "comments": {"nodes": [{"id": "PRRC_f", "line": null, "originalLine": null,
                    "startLine": null, "outdated": false, "subjectType": "FILE",
                    "body": "hi", "replyTo": null}]}
            }}}}"#,
        )
        .expect("parse response");
        let comment = parse_add_comment_response(&response, CommentSubject::File).expect("ok");
        assert_eq!(comment.subject, CommentSubject::File);
        assert_eq!(comment.side, None);
        assert_eq!(comment.line, None);
        assert_eq!(comment.original_line, None);
        assert_eq!(comment.path, "a.go");
    }

    #[test]
    fn parse_add_comment_response_502s_for_a_line_comment_without_original_line() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data":{"addPullRequestReviewThread":{"thread":{
                "path": "a.go", "diffSide": "RIGHT",
                "comments": {"nodes": [{"id": "PRRC_x", "line": 7, "originalLine": null,
                    "startLine": null, "outdated": false, "subjectType": "LINE",
                    "body": "hi", "replyTo": null}]}
            }}}}"#,
        )
        .expect("parse response");
        match parse_add_comment_response(&response, CommentSubject::Line) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 502);
                assert_eq!(message, "malformed GraphQL response: missing originalLine");
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parse_add_comment_response_422s_with_a_file_message_when_a_file_thread_is_null() {
        let response: GraphqlResponse =
            serde_json::from_str(r#"{"data":{"addPullRequestReviewThread":{"thread":null}}}"#)
                .expect("parse response");
        match parse_add_comment_response(&response, CommentSubject::File) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 422);
                assert_eq!(message, "GitHub did not accept a comment on that file");
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parse_add_comment_response_422s_with_serpiffs_own_message_when_thread_is_null_with_no_errors()
     {
        // §8: GitHub returns `thread: null` with NO `errors[]` for a line
        // outside the range it accepts comments on.
        let response: GraphqlResponse =
            serde_json::from_str(r#"{"data": {"addPullRequestReviewThread": {"thread": null}}}"#)
                .expect("parse response");
        match parse_add_comment_response(&response, CommentSubject::Line) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 422);
                assert_eq!(message, "GitHub did not accept a comment on that line");
            }
            other => panic!("expected Github(422), got {other:?}"),
        }
    }

    #[test]
    fn parse_add_comment_response_422s_with_githubs_message_when_errors_are_present() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addPullRequestReviewThread": {"thread": null}},
                "errors": [{"path": ["addPullRequestReviewThread"], "message": "Filepath must be part of pull request"}]}"#,
        )
        .expect("parse response");
        match parse_add_comment_response(&response, CommentSubject::Line) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 422);
                assert_eq!(message, "Filepath must be part of pull request");
            }
            other => panic!("expected Github(422), got {other:?}"),
        }
    }

    #[test]
    fn parse_add_comment_response_trusts_the_thread_node_over_a_stray_error() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addPullRequestReviewThread": {"thread": {
                "path": "a.go", "diffSide": "LEFT",
                "comments": {"nodes": [{"id": "PRRC_new", "line": 7, "originalLine": 7,
                                          "startLine": null, "outdated": false, "subjectType": "LINE",
                                          "body": "hi", "replyTo": null}]}
            }}}, "errors": [{"path": ["addPullRequestReviewThread", "thread", "url"], "message": "An internal error occurred, please try again."}]}"#,
        )
        .expect("parse response");
        let comment = parse_add_comment_response(&response, CommentSubject::Line).expect("posted");
        assert_eq!(comment.id, "PRRC_new");
    }

    #[test]
    fn parse_update_comment_response_ok_when_the_comment_node_is_present() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"updatePullRequestReviewComment": {"pullRequestReviewComment": {"id": "PRRC_1"}}}}"#,
        )
        .expect("parse response");
        parse_update_comment_response(&response).expect("ok");
    }

    #[test]
    fn parse_update_comment_response_422s_with_githubs_message_when_the_node_is_absent() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"updatePullRequestReviewComment": null},
                "errors": [{"path": ["updatePullRequestReviewComment"], "message": "Could not resolve to a node with the global id"}]}"#,
        )
        .expect("parse response");
        match parse_update_comment_response(&response) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 422);
                assert_eq!(message, "Could not resolve to a node with the global id");
            }
            other => panic!("expected Github(422), got {other:?}"),
        }
    }

    #[test]
    fn parse_update_comment_response_502s_when_the_node_is_absent_with_no_errors_either() {
        let response: GraphqlResponse =
            serde_json::from_str(r#"{"data": {"updatePullRequestReviewComment": null}}"#)
                .expect("parse response");
        match parse_update_comment_response(&response) {
            Err(Error::Github { status, .. }) => assert_eq!(status, 502),
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    // -- Review threads (M4 段階 4, docs/design.md §16 "スレッド") ----------

    #[test]
    fn threads_query_keeps_its_fields_apart() {
        // Same regression `viewed_state_query_keeps_its_fields_apart` and
        // friends guard against.
        for pair in [
            "id headRefOid",
            "viewerLatestReview { submittedAt }",
            "reviewThreads(first:100, after:$after)",
            "line originalLine diffSide startDiffSide isResolved isOutdated",
            "viewerCanResolve viewerCanUnresolve resolvedBy { login } subjectType",
            "id state body createdAt url publishedAt startLine pullRequestReview { id } author { login avatarUrl __typename } viewerDidAuthor",
        ] {
            assert!(
                PULL_REQUEST_THREADS_QUERY.contains(pair),
                "query is missing {pair:?}: {PULL_REQUEST_THREADS_QUERY}"
            );
        }
        // The regression this specifically guards against (m4-design §8/§14):
        // the THREAD's own `startLine` equals `line` even for a single-line
        // thread, so it must not be requested at the thread level at all —
        // only the COMMENT's own `startLine` (already covered by the pair
        // above) is read.
        assert!(
            !PULL_REQUEST_THREADS_QUERY.contains("line originalLine startLine"),
            "the thread-level startLine must not be requested: {PULL_REQUEST_THREADS_QUERY}"
        );
        assert!(
            !PULL_REQUEST_THREADS_QUERY.contains("replyTo"),
            "replyTo is unparsed and should not be requested: {PULL_REQUEST_THREADS_QUERY}"
        );
    }

    /// Full-flexibility comment builder — [`raw_full_comment`] below is a
    /// thin wrapper over this for the (many) call sites that don't care
    /// about `start_line`/`typename`.
    fn raw_comment(
        id: &str,
        state: &str,
        author_login: Option<&str>,
        mine: bool,
        start_line: Option<u32>,
        typename: &str,
    ) -> RawFullThreadComment {
        RawFullThreadComment {
            id: id.to_string(),
            state: state.to_string(),
            body: format!("body of {id}"),
            created_at: "2026-09-21T00:00:00Z".to_string(),
            url: format!("https://github.com/o/r/pull/1#discussion_r{id}"),
            published_at: if state == "PENDING" {
                None
            } else {
                Some("2026-09-21T00:00:05Z".to_string())
            },
            start_line,
            pull_request_review: Some(RawCommentReview {
                id: "PRR_1".to_string(),
            }),
            author: author_login.map(|login| RawCommentAuthor {
                login: login.to_string(),
                avatar_url: format!("https://avatars.example/{login}"),
                typename: typename.to_string(),
            }),
            viewer_did_author: mine,
        }
    }

    fn raw_full_comment(
        id: &str,
        state: &str,
        author_login: Option<&str>,
        mine: bool,
    ) -> RawFullThreadComment {
        raw_comment(id, state, author_login, mine, None, "User")
    }

    #[allow(clippy::too_many_arguments)]
    fn raw_full_review_thread(
        id: &str,
        path: &str,
        diff_side: &str,
        subject_type: &str,
        is_resolved: bool,
        is_outdated: bool,
        comments_has_next_page: bool,
        comments: Vec<RawFullThreadComment>,
    ) -> RawThread {
        RawThread {
            id: id.to_string(),
            path: path.to_string(),
            line: Some(10),
            original_line: Some(10),
            // Same side as `diff_side` (i.e. not a mixed-side range) — the
            // common case every existing fixture wants; tests that need a
            // genuine or mixed-side range mutate this field (and a
            // comment's own `start_line`) after construction, the same way
            // other tests below mutate `line`/`original_line`.
            start_diff_side: Some(diff_side.to_string()),
            diff_side: diff_side.to_string(),
            is_resolved,
            is_outdated,
            viewer_can_resolve: !is_resolved,
            viewer_can_unresolve: is_resolved,
            resolved_by: if is_resolved {
                Some(RawLogin {
                    login: "noi".to_string(),
                })
            } else {
                None
            },
            subject_type: subject_type.to_string(),
            comments: RawFullThreadCommentsConnection {
                page_info: RawThreadCommentsPageInfo {
                    has_next_page: comments_has_next_page,
                },
                nodes: comments,
            },
        }
    }

    #[test]
    fn resolve_comment_author_treats_a_null_author_as_ghost() {
        let (login, avatar_url, bot) = resolve_comment_author(None);
        assert_eq!(login, "ghost");
        assert_eq!(avatar_url, "");
        assert!(!bot);
    }

    #[test]
    fn resolve_comment_author_marks_a_bot_typename() {
        let (login, _avatar_url, bot) = resolve_comment_author(Some(RawCommentAuthor {
            login: "serpiff-bot".to_string(),
            avatar_url: "https://avatars.example/bot".to_string(),
            typename: "Bot".to_string(),
        }));
        assert_eq!(login, "serpiff-bot");
        assert!(bot);
    }

    #[test]
    fn assemble_threads_takes_a_thread_by_someone_else_with_a_reply_by_the_viewer() {
        let threads = vec![raw_full_review_thread(
            "PRRT_1",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            false,
            false,
            vec![
                raw_full_comment("PRRC_1", "SUBMITTED", Some("alice"), false),
                raw_full_comment("PRRC_2", "PENDING", Some("noi"), true),
            ],
        )];
        let result = assemble_threads(threads).expect("assemble");
        assert_eq!(result.len(), 1);
        let thread = &result[0];
        assert_eq!(thread.comments.len(), 2);
        assert_eq!(thread.comments[0].author.login, "alice");
        assert!(!thread.comments[0].mine);
        assert!(!thread.comments[0].pending);
        assert_eq!(thread.comments[1].author.login, "noi");
        assert!(thread.comments[1].mine);
        assert!(thread.comments[1].pending);
    }

    #[test]
    fn assemble_threads_keeps_a_pending_only_thread() {
        let threads = vec![raw_full_review_thread(
            "PRRT_2",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            false,
            false,
            vec![raw_full_comment("PRRC_1", "PENDING", Some("noi"), true)],
        )];
        let result = assemble_threads(threads).expect("assemble");
        assert_eq!(result.len(), 1);
        assert!(result[0].comments[0].pending);
    }

    #[test]
    fn assemble_threads_reports_resolved_and_who_resolved_it() {
        let threads = vec![raw_full_review_thread(
            "PRRT_3",
            "a.go",
            "RIGHT",
            "LINE",
            true,
            false,
            false,
            vec![raw_full_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("alice"),
                false,
            )],
        )];
        let result = assemble_threads(threads).expect("assemble");
        assert_eq!(result.len(), 1);
        assert!(result[0].resolved);
        assert_eq!(result[0].resolved_by.as_deref(), Some("noi"));
        // `is_resolved` in `raw_full_review_thread` sets `viewerCanUnresolve`
        // true (and `viewerCanResolve` false) — `can_resolve` collapses the
        // two.
        assert!(result[0].can_resolve);
    }

    #[test]
    fn assemble_threads_can_resolve_is_false_when_the_viewer_can_do_neither() {
        let mut thread = raw_full_review_thread(
            "PRRT_neither",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            false,
            false,
            vec![raw_full_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("alice"),
                false,
            )],
        );
        thread.viewer_can_resolve = false;
        thread.viewer_can_unresolve = false;

        let result = assemble_threads(vec![thread]).expect("assemble");
        assert_eq!(result.len(), 1);
        assert!(!result[0].can_resolve);
    }

    #[test]
    fn assemble_threads_keeps_a_left_side_thread() {
        let threads = vec![raw_full_review_thread(
            "PRRT_left",
            "a.go",
            "LEFT",
            "LINE",
            false,
            false,
            false,
            vec![raw_full_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("alice"),
                false,
            )],
        )];
        let result = assemble_threads(threads).expect("assemble");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].side, Some(DiffSide::Left));
    }

    #[test]
    fn assemble_threads_marks_a_bot_author_end_to_end() {
        let threads = vec![raw_full_review_thread(
            "PRRT_bot",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            false,
            false,
            vec![raw_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("serpiff-bot"),
                false,
                None,
                "Bot",
            )],
        )];
        let result = assemble_threads(threads).expect("assemble");
        assert_eq!(result.len(), 1);
        assert!(result[0].comments[0].author.bot);
        assert_eq!(result[0].comments[0].author.login, "serpiff-bot");
    }

    #[test]
    fn assemble_threads_keeps_a_published_outdated_thread() {
        let mut t = raw_full_review_thread(
            "PRRT_4",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            true,
            false,
            vec![raw_full_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("alice"),
                false,
            )],
        );
        t.line = None;
        let threads = vec![t];
        let result = assemble_threads(threads).expect("assemble");
        assert_eq!(result.len(), 1);
        assert!(result[0].outdated);
        assert_eq!(result[0].line, None);
        assert_eq!(result[0].original_line, Some(10));
        assert_eq!(result[0].comments.len(), 1);
    }

    #[test]
    fn assemble_threads_keeps_a_resolved_outdated_thread_with_its_resolver() {
        let mut t = raw_full_review_thread(
            "PRRT_res",
            "a.go",
            "RIGHT",
            "LINE",
            true,
            true,
            false,
            vec![raw_full_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("alice"),
                false,
            )],
        );
        t.line = None;
        let threads = vec![t];
        let result = assemble_threads(threads).expect("assemble");
        assert_eq!(result.len(), 1);
        assert!(result[0].outdated);
        assert!(result[0].resolved);
        assert_eq!(result[0].resolved_by.as_deref(), Some("noi"));
    }

    #[test]
    fn assemble_threads_keeps_a_published_outdated_left_side_thread_with_its_line() {
        // §8: a LEFT-side thread keeps its `line` even once outdated.
        let threads = vec![raw_full_review_thread(
            "PRRT_left",
            "a.go",
            "LEFT",
            "LINE",
            false,
            true,
            false,
            vec![raw_full_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("alice"),
                false,
            )],
        )];
        let result = assemble_threads(threads).expect("assemble");
        assert_eq!(result.len(), 1);
        assert!(result[0].outdated);
        assert_eq!(result[0].side, Some(DiffSide::Left));
        assert_eq!(result[0].line, Some(10));
    }

    #[test]
    fn assemble_threads_keeps_a_published_outdated_right_side_multi_line_thread() {
        // Measured on GitHub: a RIGHT-side outdated range has `line` and
        // `startLine` both null, only `originalLine` stays.
        let mut t = raw_full_review_thread(
            "PRRT_multi",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            true,
            false,
            vec![raw_full_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("alice"),
                false,
            )],
        );
        t.line = None;
        t.original_line = Some(16);
        let result = assemble_threads(vec![t]).expect("assemble");
        assert_eq!(result.len(), 1);
        assert!(result[0].outdated);
        assert_eq!(result[0].line, None);
        assert_eq!(result[0].start_line, None);
        assert_eq!(result[0].original_line, Some(16));
    }

    #[test]
    fn assemble_threads_keeps_a_published_outdated_left_side_multi_line_thread() {
        // A LEFT-side outdated range keeps `line` and `startLine`.
        let mut t = raw_full_review_thread(
            "PRRT_multi_left",
            "a.go",
            "LEFT",
            "LINE",
            false,
            true,
            false,
            vec![raw_full_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("alice"),
                false,
            )],
        );
        t.comments.nodes[0].start_line = Some(7);
        let result = assemble_threads(vec![t]).expect("assemble");
        assert_eq!(result.len(), 1);
        assert!(result[0].outdated);
        assert_eq!(result[0].start_line, Some(7));
        assert_eq!(result[0].line, Some(10));
    }

    #[test]
    fn assemble_threads_keeps_every_comment_of_a_published_outdated_thread_with_replies() {
        let mut t = raw_full_review_thread(
            "PRRT_replies",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            true,
            false,
            vec![
                raw_full_comment("PRRC_1", "SUBMITTED", Some("alice"), false),
                raw_full_comment("PRRC_2", "SUBMITTED", Some("noi"), true),
                raw_full_comment("PRRC_3", "SUBMITTED", Some("bob"), false),
            ],
        );
        t.line = None;
        let threads = vec![t];
        let result = assemble_threads(threads).expect("assemble");
        assert_eq!(result.len(), 1);
        let ids: Vec<&str> = result[0].comments.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, vec!["PRRC_1", "PRRC_2", "PRRC_3"]);
        assert!(result[0].comments[1].mine);
    }

    #[test]
    fn assemble_threads_keeps_an_outdated_thread_with_a_pending_comment_of_its_own() {
        let threads = vec![raw_full_review_thread(
            "PRRT_5",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            true,
            false,
            vec![raw_full_comment("PRRC_1", "PENDING", Some("noi"), true)],
        )];
        let result = assemble_threads(threads).expect("assemble");
        assert_eq!(result.len(), 1);
        assert!(result[0].outdated);
    }

    #[test]
    fn assemble_threads_reads_a_file_subject_thread_ignoring_its_meaningless_position() {
        let mut t = raw_full_review_thread(
            "PRRT_6",
            "a.go",
            "RIGHT",
            "FILE",
            false,
            false,
            false,
            vec![raw_full_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("alice"),
                false,
            )],
        );
        // What GitHub really returns for a FILE thread (docs/github-api.md
        // §13): `line` / `originalLine` 1, `diffSide` RIGHT.
        t.line = Some(1);
        t.original_line = Some(1);
        t.start_diff_side = None;
        let result = assemble_threads(vec![t]).expect("assemble");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].subject, CommentSubject::File);
        assert_eq!(result[0].side, None);
        assert_eq!(result[0].line, None);
        assert_eq!(result[0].start_line, None);
        assert_eq!(result[0].original_line, None);
        assert_eq!(result[0].comments.len(), 1);
    }

    #[test]
    fn assemble_threads_keeps_file_threads_in_the_returned_order() {
        let file_thread = |id: &str| {
            let mut t = raw_full_review_thread(
                id,
                "a.go",
                "RIGHT",
                "FILE",
                false,
                false,
                false,
                vec![raw_full_comment(
                    "PRRC_1",
                    "SUBMITTED",
                    Some("alice"),
                    false,
                )],
            );
            t.line = Some(1);
            t.original_line = Some(1);
            t
        };
        // Ids whose string order is the reverse of the returned (created) order.
        let result =
            assemble_threads(vec![file_thread("PRRT_z"), file_thread("PRRT_a")]).expect("assemble");
        let ids: Vec<&str> = result.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["PRRT_z", "PRRT_a"]);
    }

    #[test]
    fn assemble_threads_sorts_file_threads_first_within_a_path() {
        let mk = |id: &str, path: &str, subject: &str| {
            raw_full_review_thread(
                id,
                path,
                "RIGHT",
                subject,
                false,
                false,
                false,
                vec![raw_full_comment(
                    "PRRC_1",
                    "SUBMITTED",
                    Some("alice"),
                    false,
                )],
            )
        };
        let mut line = mk("PRRT_a_line", "a.go", "LINE");
        line.line = Some(2);
        line.original_line = Some(2);
        let result = assemble_threads(vec![
            mk("PRRT_b_file", "b.go", "FILE"),
            line,
            mk("PRRT_a_file", "a.go", "FILE"),
        ])
        .expect("assemble");
        let ids: Vec<&str> = result.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["PRRT_a_file", "PRRT_a_line", "PRRT_b_file"]);
    }

    #[test]
    fn assemble_threads_keeps_a_thread_with_more_than_100_comments_logging_a_warning() {
        // `comments(first:100)` already caps the nodes GitHub sends; this
        // just checks a truthy `hasNextPage` doesn't error or drop the
        // thread — only warns (not asserted here, no log capture in this
        // test suite).
        let threads = vec![raw_full_review_thread(
            "PRRT_7",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            false,
            true,
            vec![raw_full_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("alice"),
                false,
            )],
        )];
        let result = assemble_threads(threads).expect("assemble");
        assert_eq!(result.len(), 1);
    }

    #[test]
    fn assemble_threads_sorts_by_path_then_line_then_id() {
        let mut t1 = raw_full_review_thread(
            "PRRT_z",
            "b.go",
            "RIGHT",
            "LINE",
            false,
            false,
            false,
            vec![raw_full_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("alice"),
                false,
            )],
        );
        t1.line = Some(5);
        t1.original_line = Some(5);
        let mut t2 = raw_full_review_thread(
            "PRRT_a",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            false,
            false,
            vec![raw_full_comment(
                "PRRC_2",
                "SUBMITTED",
                Some("alice"),
                false,
            )],
        );
        t2.line = Some(20);
        t2.original_line = Some(20);
        let mut t3 = raw_full_review_thread(
            "PRRT_b",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            false,
            false,
            vec![raw_full_comment(
                "PRRC_3",
                "SUBMITTED",
                Some("alice"),
                false,
            )],
        );
        t3.line = Some(3);
        t3.original_line = Some(3);

        let result = assemble_threads(vec![t1, t2, t3]).expect("assemble");
        let ids: Vec<&str> = result.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, vec!["PRRT_b", "PRRT_a", "PRRT_z"]);
    }

    #[test]
    fn assemble_threads_uses_original_line_to_sort_an_outdated_thread_with_no_current_line() {
        let mut t = raw_full_review_thread(
            "PRRT_out",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            true,
            false,
            vec![raw_full_comment("PRRC_1", "PENDING", Some("noi"), true)],
        );
        t.line = None;
        t.original_line = Some(99);

        let result = assemble_threads(vec![t]).expect("assemble");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].line, None);
        assert_eq!(result[0].original_line, Some(99));
    }

    // -- `Thread.start_line` comes from the OPENING COMMENT, not the thread
    // (m4-design §8/§14: the thread's own `startLine` equals `line` even
    // for a single-line thread — the exact trap stage 3 already avoided
    // for `PendingComment.start_line`). --------------------------------

    #[test]
    fn assemble_threads_start_line_is_none_for_a_single_line_thread() {
        // The opening comment's own `startLine` is `None` — what GitHub
        // actually sends for a single-line comment (§8). Before the fix,
        // reading the THREAD's own `startLine` here would have produced
        // `Some(line)` instead.
        let threads = vec![raw_full_review_thread(
            "PRRT_single",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            false,
            false,
            vec![raw_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("alice"),
                false,
                None,
                "User",
            )],
        )];
        let result = assemble_threads(threads).expect("assemble");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].start_line, None);
    }

    #[test]
    fn assemble_threads_keeps_start_line_for_a_genuine_range() {
        let mut thread = raw_full_review_thread(
            "PRRT_range",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            false,
            false,
            vec![raw_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("alice"),
                false,
                Some(23),
                "User",
            )],
        );
        thread.line = Some(24);
        thread.original_line = Some(24);

        let result = assemble_threads(vec![thread]).expect("assemble");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].start_line, Some(23));
    }

    #[test]
    fn assemble_threads_drops_start_line_for_a_mixed_side_range() {
        // `startDiffSide: LEFT` with the thread's own `diffSide: RIGHT` — a
        // GitHub-Web-created mixed-side range (§14). Even though the
        // opening comment reports a `startLine`, it's dropped: a same-side
        // value here would misrepresent which lines the range actually
        // spans.
        let mut thread = raw_full_review_thread(
            "PRRT_mixed",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            false,
            false,
            vec![raw_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("alice"),
                false,
                Some(23),
                "User",
            )],
        );
        thread.start_diff_side = Some("LEFT".to_string());

        let result = assemble_threads(vec![thread]).expect("assemble");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].start_line, None);
    }

    #[test]
    fn assemble_threads_keeps_start_line_when_start_diff_side_is_null() {
        // A single-line thread's `startDiffSide` may simply be absent
        // (`null`) rather than mirroring `diffSide` — treated as "not
        // mixed" (`raw_full_review_thread`'s own default already covers
        // the common "mirrors diffSide" case; this covers the other
        // observed shape).
        let mut thread = raw_full_review_thread(
            "PRRT_null_start_side",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            false,
            false,
            vec![raw_comment(
                "PRRC_1",
                "SUBMITTED",
                Some("alice"),
                false,
                Some(23),
                "User",
            )],
        );
        thread.start_diff_side = None;

        let result = assemble_threads(vec![thread]).expect("assemble");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].start_line, Some(23));
    }

    #[test]
    fn parse_threads_page_parses_a_real_page() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data":{"repository":{"pullRequest":{
                "id": "PR_x",
                "headRefOid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "reviewThreads": { "pageInfo": { "hasNextPage": false, "endCursor": null }, "nodes": [] }
            }}}}"#,
        )
        .expect("parse response");
        let page = parse_threads_page(&response).expect("parse page");
        assert_eq!(page.id, "PR_x");
        assert!(page.review_threads.nodes.is_empty());
    }

    #[test]
    fn parse_threads_page_404s_with_the_graphql_error_when_pull_request_is_null() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{
                "data": { "repository": { "pullRequest": null } },
                "errors": [{ "path": ["repository", "pullRequest"], "message": "Could not resolve to a PullRequest with the number of 999." }]
            }"#,
        )
        .expect("parse response");
        match parse_threads_page(&response) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 404);
                assert_eq!(
                    message,
                    "Could not resolve to a PullRequest with the number of 999."
                );
            }
            other => panic!("expected Github(404), got {other:?}"),
        }
    }

    #[test]
    fn parse_threads_page_502s_when_data_is_entirely_null() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"errors": [{"message": "Something went wrong while executing your query."}]}"#,
        )
        .expect("parse response");
        match parse_threads_page(&response) {
            Err(Error::Github { status, .. }) => assert_eq!(status, 502),
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    #[test]
    fn pull_request_threads_paginates_reviewthreads_across_two_pages() {
        // Two pages, one thread each — checks the `after`/`hasNextPage`
        // cursor handoff `pull_request_threads_at` drives, same style as
        // `pending_comments_pagination_hands_off_cursors_and_terminates_across_two_pages_each`
        // but exercised through the real (offline) parsing helpers rather
        // than the network path.
        fn threads_page_json(has_next: bool, cursor: Option<&str>, thread_id: &str) -> String {
            let cursor_json = match cursor {
                Some(c) => format!("\"{c}\""),
                None => "null".to_string(),
            };
            format!(
                r#"{{"data":{{"repository":{{"pullRequest":{{
                    "id": "PR_x",
                    "headRefOid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    "reviewThreads": {{
                        "pageInfo": {{ "hasNextPage": {has_next}, "endCursor": {cursor_json} }},
                        "nodes": [{{
                            "id": "{thread_id}", "path": "a.go", "line": 1, "originalLine": 1,
                            "diffSide": "RIGHT", "startDiffSide": null, "isResolved": false,
                            "isOutdated": false, "viewerCanResolve": true, "viewerCanUnresolve": false,
                            "resolvedBy": null, "subjectType": "LINE",
                            "comments": {{ "pageInfo": {{ "hasNextPage": false }},
                                "nodes": [{{ "id": "PRRC_{thread_id}", "state": "SUBMITTED",
                                    "body": "hi", "createdAt": "2026-09-21T00:00:00Z", "startLine": null,
                                    "author": {{ "login": "alice", "avatarUrl": "u", "__typename": "User" }},
                                    "viewerDidAuthor": false }}]
                            }}
                        }}]
                    }}
                }}}}}}}}"#
            )
        }

        let page1: GraphqlResponse =
            serde_json::from_str(&threads_page_json(true, Some("cursor1"), "PRRT_1"))
                .expect("parse page 1");
        let parsed1 = parse_threads_page(&page1).expect("parse page 1");
        assert!(parsed1.review_threads.page_info.has_next_page);
        assert_eq!(parsed1.review_threads.nodes.len(), 1);

        let page2: GraphqlResponse =
            serde_json::from_str(&threads_page_json(false, None, "PRRT_2")).expect("parse page 2");
        let parsed2 = parse_threads_page(&page2).expect("parse page 2");
        assert!(!parsed2.review_threads.page_info.has_next_page);

        let mut all = parsed1.review_threads.nodes;
        all.extend(parsed2.review_threads.nodes);
        let assembled = assemble_threads(all).expect("assemble");
        assert_eq!(assembled.len(), 2);
    }

    #[test]
    fn assemble_threads_carries_published_at_and_none_for_a_pending_comment() {
        let threads = vec![raw_full_review_thread(
            "PRRT_1",
            "a.go",
            "RIGHT",
            "LINE",
            false,
            false,
            false,
            vec![
                raw_full_comment("PRRC_pub", "SUBMITTED", Some("alice"), false),
                raw_full_comment("PRRC_pend", "PENDING", Some("noi"), true),
            ],
        )];
        let result = assemble_threads(threads).expect("assemble");
        let comments = &result[0].comments;
        assert_eq!(
            comments[0].published_at.as_deref(),
            Some("2026-09-21T00:00:05Z")
        );
        assert_eq!(comments[1].published_at, None);
    }

    fn threads_page_with_review(review: &str) -> GraphqlResponse {
        serde_json::from_str(&format!(
            r#"{{"data":{{"repository":{{"pullRequest":{{
                "id": "PR_x",
                "headRefOid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "viewerLatestReview": {review},
                "reviewThreads": {{
                    "pageInfo": {{ "hasNextPage": false, "endCursor": null }},
                    "nodes": [{{
                        "id": "PRRT_1", "path": "a.go", "line": 1, "originalLine": 1,
                        "diffSide": "RIGHT", "startDiffSide": null, "isResolved": false,
                        "isOutdated": false, "viewerCanResolve": true, "viewerCanUnresolve": false,
                        "resolvedBy": null, "subjectType": "LINE",
                        "comments": {{ "pageInfo": {{ "hasNextPage": false }},
                            "nodes": [
                              {{ "id": "PRRC_1", "state": "SUBMITTED", "body": "hi",
                                "createdAt": "2026-10-15T01:00:00Z", "publishedAt": "2026-10-15T01:00:02Z",
                                "url": "https://github.com/o/r/pull/1#discussion_r1",
                                "startLine": null,
                                "pullRequestReview": {{ "id": "PRR_a" }},
                                "author": {{ "login": "alice", "avatarUrl": "u", "__typename": "User" }},
                                "viewerDidAuthor": false }},
                              {{ "id": "PRRC_2", "state": "PENDING", "body": "wip",
                                "createdAt": "2026-10-15T02:00:00Z", "publishedAt": null,
                                "startLine": null,
                                "pullRequestReview": null,
                                "author": {{ "login": "noi", "avatarUrl": "u", "__typename": "User" }},
                                "viewerDidAuthor": true }},
                              {{ "id": "PRRC_3", "state": "SUBMITTED", "body": "no review field",
                                "createdAt": "2026-10-15T03:00:00Z", "publishedAt": "2026-10-15T03:00:02Z",
                                "startLine": null,
                                "author": {{ "login": "alice", "avatarUrl": "u", "__typename": "User" }},
                                "viewerDidAuthor": false }}
                            ]
                        }}
                    }}]
                }}
            }}}}}}}}"#
        ))
        .expect("parse response")
    }

    #[test]
    fn parse_threads_page_reads_viewer_latest_review_and_published_at() {
        let page = parse_threads_page(&threads_page_with_review(
            r#"{ "submittedAt": "2026-10-15T00:30:00Z" }"#,
        ))
        .expect("parse page");
        assert_eq!(
            page.viewer_latest_review.and_then(|r| r.submitted_at),
            Some("2026-10-15T00:30:00Z".to_string())
        );
        let result = assemble_threads(page.review_threads.nodes).expect("assemble");
        let comments = &result[0].comments;
        assert_eq!(
            comments[0].published_at.as_deref(),
            Some("2026-10-15T01:00:02Z")
        );
        assert_eq!(comments[1].published_at, None);
    }

    #[test]
    fn parse_threads_page_reads_each_comments_url() {
        let page = parse_threads_page(&threads_page_with_review("null")).expect("parse page");
        let result = assemble_threads(page.review_threads.nodes).expect("assemble");
        let comments = &result[0].comments;
        assert_eq!(
            comments[0].url,
            "https://github.com/o/r/pull/1#discussion_r1"
        );
        // A node without the field reads as empty rather than failing.
        assert_eq!(comments[1].url, "");
    }

    #[test]
    fn parse_threads_page_reads_review_id_present_null_and_absent() {
        let page = parse_threads_page(&threads_page_with_review("null")).expect("parse page");
        let result = assemble_threads(page.review_threads.nodes).expect("assemble");
        let comments = &result[0].comments;
        assert_eq!(comments[0].review_id.as_deref(), Some("PRR_a"));
        assert_eq!(comments[1].review_id, None);
        assert_eq!(comments[2].review_id, None);
    }

    #[test]
    fn add_reply_mutation_requests_the_review_id() {
        assert!(
            ADD_REPLY_MUTATION.contains("pullRequestReview { id }"),
            "mutation is missing pullRequestReview: {ADD_REPLY_MUTATION}"
        );
    }

    #[test]
    fn parse_threads_page_reads_a_null_viewer_latest_review_as_none() {
        let page = parse_threads_page(&threads_page_with_review("null")).expect("parse page");
        assert!(page.viewer_latest_review.is_none());
    }

    #[test]
    fn parse_add_reply_response_reads_a_null_published_at_as_none() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addPullRequestReviewThreadReply": {"comment": {
                "id": "PRRC_reply", "state": "PENDING", "body": "thanks",
                "createdAt": "2026-09-21T00:00:00Z", "publishedAt": null,
                "author": { "login": "noi", "avatarUrl": "u", "__typename": "User" },
                "viewerDidAuthor": true
            }}}}"#,
        )
        .expect("parse response");
        let comment = parse_add_reply_response(&response).expect("ok");
        assert_eq!(comment.published_at, None);
    }

    #[test]
    fn parse_add_reply_response_builds_a_thread_comment() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addPullRequestReviewThreadReply": {"comment": {
                "id": "PRRC_reply", "state": "PENDING", "body": "thanks",
                "createdAt": "2026-09-21T00:00:00Z",
                "pullRequestReview": { "id": "PRR_pending" },
                "author": { "login": "noi", "avatarUrl": "u", "__typename": "User" },
                "viewerDidAuthor": true
            }}}}"#,
        )
        .expect("parse response");
        let comment = parse_add_reply_response(&response).expect("ok");
        assert_eq!(comment.review_id.as_deref(), Some("PRR_pending"));
        assert_eq!(comment.id, "PRRC_reply");
        assert_eq!(comment.author.login, "noi");
        assert!(comment.pending);
        assert!(comment.mine);
    }

    #[test]
    fn parse_add_reply_response_treats_a_null_author_as_ghost() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addPullRequestReviewThreadReply": {"comment": {
                "id": "PRRC_reply", "state": "PENDING", "body": "thanks",
                "createdAt": "2026-09-21T00:00:00Z",
                "author": null, "viewerDidAuthor": true
            }}}}"#,
        )
        .expect("parse response");
        let comment = parse_add_reply_response(&response).expect("ok");
        assert_eq!(comment.author.login, "ghost");
        assert_eq!(comment.author.avatar_url, "");
    }

    #[test]
    fn parse_add_reply_response_422s_with_githubs_message_when_the_comment_is_absent() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addPullRequestReviewThreadReply": null},
                "errors": [{"path": ["addPullRequestReviewThreadReply"], "message": "Could not resolve to a node with the global id"}]}"#,
        )
        .expect("parse response");
        match parse_add_reply_response(&response) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 422);
                assert_eq!(message, "Could not resolve to a node with the global id");
            }
            other => panic!("expected Github(422), got {other:?}"),
        }
    }

    #[test]
    fn parse_add_reply_response_trusts_the_comment_node_over_a_stray_error() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addPullRequestReviewThreadReply": {"comment": {
                "id": "PRRC_reply", "state": "PENDING", "body": "thanks",
                "createdAt": "2026-09-21T00:00:00Z",
                "author": { "login": "noi", "avatarUrl": "u", "__typename": "User" },
                "viewerDidAuthor": true
            }}}, "errors": [{"path": ["addPullRequestReviewThreadReply", "comment", "url"], "message": "An internal error occurred, please try again."}]}"#,
        )
        .expect("parse response");
        let comment = parse_add_reply_response(&response).expect("posted");
        assert_eq!(comment.id, "PRRC_reply");
    }

    #[test]
    fn build_add_reply_input_always_includes_the_review_id() {
        // Regression: an earlier version omitted `pullRequestReviewId`,
        // relying on GitHub's implicit join to the reviewer's pending
        // review — which also means a vanished pending review would
        // silently PUBLISH the reply instead of erroring (see
        // `add_reply`'s own doc).
        let input = build_add_reply_input("PRRT_1", "PRR_1", "thanks");
        let obj = input.as_object().expect("object");
        assert_eq!(
            obj.get("pullRequestReviewThreadId"),
            Some(&serde_json::json!("PRRT_1"))
        );
        assert_eq!(
            obj.get("pullRequestReviewId"),
            Some(&serde_json::json!("PRR_1"))
        );
        assert_eq!(obj.get("body"), Some(&serde_json::json!("thanks")));
    }

    #[test]
    fn edit_conversation_mutations_target_the_right_fields() {
        assert!(UPDATE_ISSUE_COMMENT_MUTATION.contains("updateIssueComment"));
        assert!(UPDATE_ISSUE_COMMENT_MUTATION.contains("UpdateIssueCommentInput"));
        assert!(UPDATE_REVIEW_BODY_MUTATION.contains("updatePullRequestReview"));
        assert!(UPDATE_REVIEW_BODY_MUTATION.contains("UpdatePullRequestReviewInput"));
    }

    #[test]
    fn parse_edit_mutation_response_ok_422_and_502() {
        let ok: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"updateIssueComment": {"issueComment": {"id": "IC_1"}}}}"#,
        )
        .expect("parse response");
        parse_edit_mutation_response(&ok, "updateIssueComment", "issueComment").expect("ok");

        // docs/github-api.md §7: a blank body is `data.<field>: null` + errors[0].
        let refused: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"updatePullRequestReview": null},
                "errors": [{"type": "UNPROCESSABLE", "message": "Body required for pull request reviews that are comments or requesting changes"}]}"#,
        )
        .expect("parse response");
        match parse_edit_mutation_response(&refused, "updatePullRequestReview", "pullRequestReview")
        {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 422);
                assert!(message.starts_with("Body required"));
            }
            other => panic!("expected Github(422), got {other:?}"),
        }

        let empty: GraphqlResponse =
            serde_json::from_str(r#"{"data": {"updateIssueComment": null}}"#)
                .expect("parse response");
        match parse_edit_mutation_response(&empty, "updateIssueComment", "issueComment") {
            Err(Error::Github { status, .. }) => assert_eq!(status, 502),
            other => panic!("expected Github(502), got {other:?}"),
        }

        // docs/github-api.md §7: the comment's blank-body shape, measured.
        let blank: GraphqlResponse = serde_json::from_str(
            r#"{"data":{"updateIssueComment":{"issueComment":null}},"errors":[{"type":"UNPROCESSABLE","message":"Body cannot be blank"}]}"#,
        )
        .expect("parse response");
        match parse_edit_mutation_response(&blank, "updateIssueComment", "issueComment") {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 422);
                assert_eq!(message, "Body cannot be blank");
            }
            other => panic!("expected Github(422), got {other:?}"),
        }

        // A node together with an error: the node decides, the edit applied.
        let both: GraphqlResponse = serde_json::from_str(
            r#"{"data":{"updateIssueComment":{"issueComment":{"id":"IC_1"}}},"errors":[{"message":"stray"}]}"#,
        )
        .expect("parse response");
        parse_edit_mutation_response(&both, "updateIssueComment", "issueComment").expect("ok");
    }

    #[test]
    fn delete_issue_comment_mutation_targets_the_right_field() {
        assert!(DELETE_ISSUE_COMMENT_MUTATION.contains("deleteIssueComment"));
        assert!(DELETE_ISSUE_COMMENT_MUTATION.contains("$input:DeleteIssueCommentInput!"));
    }

    #[tokio::test]
    async fn delete_issue_comment_at_succeeds_on_a_clean_response() {
        let body = r#"{"data":{"deleteIssueComment":{"clientMutationId":null}}}"#;
        let base =
            spawn_one_shot_http_server(200, "application/json", body.as_bytes().to_vec()).await;
        delete_issue_comment_at(&base, "tok", "IC_1")
            .await
            .expect("ok");
    }

    #[tokio::test]
    async fn delete_issue_comment_at_maps_a_graphql_error_to_422() {
        let body = r#"{"data":{"deleteIssueComment":null},"errors":[{"message":"Could not resolve to a node"}]}"#;
        let base =
            spawn_one_shot_http_server(200, "application/json", body.as_bytes().to_vec()).await;
        match delete_issue_comment_at(&base, "tok", "IC_1").await {
            Err(Error::Github {
                status: 422,
                message,
            }) => {
                assert!(message.contains("Could not resolve"));
            }
            other => panic!("expected 422, got {other:?}"),
        }
    }

    #[test]
    fn delete_review_mutation_targets_the_right_field() {
        assert!(DELETE_REVIEW_MUTATION.contains("deletePullRequestReview"));
        assert!(DELETE_REVIEW_MUTATION.contains("DeletePullRequestReviewInput"));
    }

    #[test]
    fn parse_thread_resolution_response_parses_a_resolved_thread() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"resolveReviewThread": {"thread": {"isResolved": true, "resolvedBy": {"login": "noi"}}}}}"#,
        )
        .expect("parse response");
        let resolution =
            parse_thread_resolution_response(&response, "resolveReviewThread").expect("ok");
        assert!(resolution.resolved);
        assert_eq!(resolution.resolved_by.as_deref(), Some("noi"));
    }

    #[test]
    fn parse_thread_resolution_response_parses_an_unresolved_thread() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"unresolveReviewThread": {"thread": {"isResolved": false, "resolvedBy": null}}}}"#,
        )
        .expect("parse response");
        let resolution =
            parse_thread_resolution_response(&response, "unresolveReviewThread").expect("ok");
        assert!(!resolution.resolved);
        assert_eq!(resolution.resolved_by, None);
    }

    #[test]
    fn parse_thread_resolution_response_422s_with_githubs_message_when_the_node_is_absent() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"resolveReviewThread": null},
                "errors": [{"path": ["resolveReviewThread"], "message": "You do not have permission to resolve this thread."}]}"#,
        )
        .expect("parse response");
        match parse_thread_resolution_response(&response, "resolveReviewThread") {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 422);
                assert_eq!(
                    message,
                    "You do not have permission to resolve this thread."
                );
            }
            other => panic!("expected Github(422), got {other:?}"),
        }
    }

    // -- review_requests (Issue #497) ----------------------------------------

    fn repo_pairs(n: usize) -> Vec<(String, String)> {
        (0..n).map(|i| ("o".to_string(), format!("r{i}"))).collect()
    }

    #[test]
    fn review_request_search_queries_lists_repos_in_one_search() {
        let repos = vec![
            ("noi".to_string(), "serpiff".to_string()),
            ("noi".to_string(), "serpiff-examples".to_string()),
        ];
        assert_eq!(
            review_request_search_queries(&repos),
            vec![
                "repo:noi/serpiff repo:noi/serpiff-examples is:open is:pr review-requested:@me sort:updated-desc"
            ]
        );
    }

    #[test]
    fn review_request_search_queries_splits_every_ten_repos() {
        assert_eq!(review_request_search_queries(&repo_pairs(10)).len(), 1);
        let queries = review_request_search_queries(&repo_pairs(11));
        assert_eq!(queries.len(), 2);
        assert!(queries[0].starts_with("repo:o/r0 "));
        assert!(queries[0].contains("repo:o/r9 "));
        assert!(!queries[0].contains("repo:o/r10"));
        assert!(queries[1].starts_with("repo:o/r10 is:open"));
        assert_eq!(review_request_search_queries(&repo_pairs(25)).len(), 3);
    }

    #[test]
    fn review_requests_graphql_aliases_each_search() {
        let doc = review_requests_graphql(2);
        assert!(doc.starts_with("query($q0:String!,$q1:String!){"));
        assert!(doc.contains("r0: search(query:$q0, type: ISSUE, first: 50)"));
        assert!(doc.contains("r1: search(query:$q1, type: ISSUE, first: 50)"));
        assert!(doc.contains("repository{ owner{login} name }"));
        assert!(doc.contains(" isCrossRepository "));
        assert!(doc.contains("\n  viewer{ login }\n"));
        assert!(doc.contains(
            "timelineItems(last: 5, itemTypes: [REVIEW_REQUESTED_EVENT]){ nodes{ ... on ReviewRequestedEvent { createdAt requestedReviewer{ __typename ... on User { login } ... on Team { slug } } } } }"
        ));
        assert!(doc.contains("number title isDraft updatedAt author{login avatarUrl} createdAt "));
        assert!(!doc.contains("r2:"));
    }

    #[test]
    fn pull_request_picker_query_has_no_timeline() {
        for forbidden in ["timelineItems", "viewer", "createdAt", "repository{"] {
            assert!(
                !PULL_REQUEST_PICKER_QUERY.contains(forbidden),
                "{forbidden} in the picker query"
            );
        }
    }

    // -- PR search (Issue #432) ---------------------------------------------

    fn search_q(q: &str) -> PullRequestSearchQuery {
        build_pull_request_search_query("o", "r", q)
    }

    #[test]
    fn search_query_for_an_empty_q_is_scope_and_default_sort() {
        let built = search_q("");
        assert_eq!(built.query, "repo:o/r is:pr sort:updated-desc");
        assert!(built.ignored.is_empty());
        assert_eq!(search_q("   ").query, built.query);
    }

    #[test]
    fn search_query_keeps_user_tokens_and_a_quoted_value_as_one_token() {
        let built = search_q(r#"is:open  label:"good first issue" fix bug"#);
        assert_eq!(
            built.query,
            r#"repo:o/r is:pr is:open label:"good first issue" fix bug sort:updated-desc"#
        );
        assert!(built.ignored.is_empty());
    }

    #[test]
    fn search_query_drops_scope_tokens_case_insensitively_and_negated() {
        let built = search_q(
            r#"repo:a/b -repo:c/d ORG:x user:y -user:z type:issue Type:pr is:issue IS:PR -is:pr is:open author:@me"#,
        );
        assert_eq!(
            built.ignored,
            [
                "repo:a/b",
                "-repo:c/d",
                "ORG:x",
                "user:y",
                "-user:z",
                "type:issue",
                "Type:pr",
                "is:issue",
                "IS:PR",
                "-is:pr"
            ]
        );
        assert_eq!(
            built.query,
            "repo:o/r is:pr is:open author:@me sort:updated-desc"
        );
    }

    #[test]
    fn search_query_keeps_other_is_values_and_text_that_only_looks_like_a_key() {
        let built = search_q(r#"is:draft is:merged "repo:a/b" -label:"x y""#);
        assert!(built.ignored.is_empty());
        assert_eq!(
            built.query,
            r#"repo:o/r is:pr is:draft is:merged "repo:a/b" -label:"x y" sort:updated-desc"#
        );
    }

    #[test]
    fn search_query_respects_an_explicit_sort_and_ignores_a_negated_one() {
        assert_eq!(
            search_q("sort:best-match picker").query,
            "repo:o/r is:pr sort:best-match picker"
        );
        assert_eq!(
            search_q("SORT:created-asc").query,
            "repo:o/r is:pr SORT:created-asc"
        );
        assert_eq!(
            search_q("-sort:created-asc").query,
            "repo:o/r is:pr -sort:created-asc sort:updated-desc"
        );
    }

    #[test]
    fn search_query_with_an_unterminated_quote_runs_to_the_end() {
        let built = search_q(r#"label:"good first repo:a/b"#);
        assert_eq!(
            built.query,
            r#"repo:o/r is:pr label:"good first repo:a/b sort:updated-desc"#
        );
        assert!(built.ignored.is_empty());
    }

    #[test]
    fn search_documents_are_pinned() {
        let field = "number title isDraft updatedAt author{login avatarUrl} state merged reviewDecision labels(first: 10){ totalCount nodes{ name color } }";
        assert_eq!(
            PULL_REQUEST_SEARCH_QUERY,
            format!(
                "\nquery($q:String!,$after:String){{\n  search(query:$q, type: ISSUE, first: 25, after:$after){{ issueCount pageInfo{{ hasNextPage endCursor }} nodes{{ ... on PullRequest {{ {field} }} }} }}\n}}"
            )
        );
        assert_eq!(
            REPO_LABELS_QUERY,
            "\nquery($owner:String!,$name:String!,$q:String,$exact:String!){\n  repository(owner:$owner, name:$name){ labels(query:$q, first: 50){ nodes{ name color description } } exact: label(name:$exact){ name color description } }\n}"
        );
        assert_eq!(
            repo_users_query(RepoUserRole::Mentionable),
            "\nquery($owner:String!,$name:String!,$q:String){\n  repository(owner:$owner, name:$name){ mentionableUsers(query:$q, first: 20){ nodes{ login name avatarUrl } } }\n}"
        );
        assert_eq!(
            repo_users_query(RepoUserRole::Assignable),
            "\nquery($owner:String!,$name:String!,$q:String){\n  repository(owner:$owner, name:$name){ assignableUsers(query:$q, first: 20){ nodes{ login name avatarUrl } } }\n}"
        );
    }

    #[test]
    fn a_sort_token_without_a_value_does_not_replace_the_default_sort() {
        assert_eq!(
            search_q("foo sort:").query,
            "repo:o/r is:pr foo sort: sort:updated-desc"
        );
        assert_eq!(
            search_q("sort: sort:created-asc").query,
            "repo:o/r is:pr sort: sort:created-asc"
        );
    }

    fn search_response(json: &str) -> GraphqlResponse {
        serde_json::from_str(json).expect("parse response")
    }

    #[test]
    fn search_response_parses_rows_state_labels_and_review_decision() {
        let page = parse_pull_request_search_response(&search_response(
            r##"{"data": {"search": {
                "issueCount": 87,
                "pageInfo": {"hasNextPage": true, "endCursor": "Y3Vyc29yOjI1"},
                "nodes": [
                    {"number": 1, "title": "Open one", "isDraft": false, "updatedAt": "2026-10-01T00:00:00Z",
                     "author": {"login": "alice", "avatarUrl": "https://a"},
                     "state": "OPEN", "merged": false, "reviewDecision": "APPROVED",
                     "labels": {"totalCount": 12, "nodes": [{"name": "bug", "color": "d73a4a"}, null, {"name": "ui", "color": "ededed"}]}},
                    null,
                    {"number": 2, "title": "Merged one", "isDraft": false, "updatedAt": "2026-10-02T00:00:00Z",
                     "author": null, "state": "MERGED", "merged": true, "reviewDecision": null,
                     "labels": {"totalCount": 0, "nodes": []}},
                    {"number": 3, "title": "Closed one", "isDraft": true, "updatedAt": "2026-10-03T00:00:00Z",
                     "author": null, "state": "CLOSED", "merged": false, "reviewDecision": "CHANGES_REQUESTED",
                     "labels": {"totalCount": 0, "nodes": []}},
                    {"number": 4, "title": "Needs review", "isDraft": false, "updatedAt": "2026-10-04T00:00:00Z",
                     "state": "OPEN", "merged": false, "reviewDecision": "REVIEW_REQUIRED",
                     "labels": {"totalCount": 0, "nodes": []}},
                    {}
                ]}}}"##,
        ))
        .expect("ok");
        assert_eq!(page.total, 87);
        assert_eq!(page.end_cursor.as_deref(), Some("Y3Vyc29yOjI1"));
        // The null node and the off-fragment `{}` are dropped.
        let numbers: Vec<u64> = page.items.iter().map(|p| p.number).collect();
        assert_eq!(numbers, [1, 2, 3, 4]);

        let open = &page.items[0];
        assert_eq!(open.state, PullRequestListState::Open);
        assert_eq!(
            open.review_decision,
            Some(PullRequestReviewDecision::Approved)
        );
        assert_eq!(open.labels_total, 12);
        assert_eq!(
            open.labels,
            [
                PullRequestListLabel {
                    name: "bug".into(),
                    color: "d73a4a".into()
                },
                PullRequestListLabel {
                    name: "ui".into(),
                    color: "ededed".into()
                }
            ]
        );
        assert_eq!(page.items[1].state, PullRequestListState::Merged);
        assert_eq!(page.items[1].review_decision, None);
        assert_eq!(page.items[2].state, PullRequestListState::Closed);
        assert_eq!(
            page.items[2].review_decision,
            Some(PullRequestReviewDecision::ChangesRequested)
        );
        assert_eq!(
            page.items[3].review_decision,
            Some(PullRequestReviewDecision::ReviewRequired)
        );
    }

    #[test]
    fn search_response_has_no_cursor_on_the_last_page() {
        let page = parse_pull_request_search_response(&search_response(
            r#"{"data": {"search": {"issueCount": 0,
                "pageInfo": {"hasNextPage": false, "endCursor": "Y3Vyc29yOjA="}, "nodes": []}}}"#,
        ))
        .expect("ok");
        assert_eq!(page.total, 0);
        assert!(page.items.is_empty());
        assert_eq!(page.end_cursor, None);
    }

    #[test]
    fn search_response_502s_with_githubs_message_on_null_data() {
        let err = parse_pull_request_search_response(&search_response(
            r#"{"data": null, "errors": [{"path": [], "message": "rate limited"}]}"#,
        ))
        .expect_err("fails");
        assert!(matches!(
            err,
            Error::Github { status: 502, ref message } if message == "rate limited"
        ));
    }

    #[test]
    fn repository_nodes_drop_nulls_and_a_null_repository_is_a_404() {
        let labels: Vec<RepoLabel> = parse_repository_nodes(
            &search_response(
                r#"{"data": {"repository": {"labels": {"nodes": [
                    {"name": "bug", "color": "d73a4a", "description": null}, null,
                    {"name": "ui", "color": "ededed", "description": "UI"}]}}}}"#,
            ),
            "labels",
        )
        .expect("ok");
        assert_eq!(labels.len(), 2);
        assert_eq!(labels[0].description, None);
        assert_eq!(labels[1].description.as_deref(), Some("UI"));

        let err = parse_repository_nodes::<RepoLabel>(
            &search_response(r#"{"data": {"repository": null}}"#),
            "labels",
        )
        .expect_err("fails");
        assert!(matches!(err, Error::Github { status: 404, .. }));
    }

    #[test]
    fn repo_users_query_names_the_connection_of_the_role() {
        assert!(
            repo_users_query(RepoUserRole::Mentionable)
                .contains("mentionableUsers(query:$q, first: 20)")
        );
        assert!(
            repo_users_query(RepoUserRole::Assignable)
                .contains("assignableUsers(query:$q, first: 20)")
        );
    }

    fn rr_event(created_at: &str, reviewer: &str) -> String {
        format!(r#"{{"createdAt": "{created_at}", "requestedReviewer": {reviewer}}}"#)
    }

    fn user(login: &str) -> String {
        format!(r#"{{"__typename": "User", "login": "{login}"}}"#)
    }

    /// One row of repo `o/r0` (PR created 2026-09-01) carrying `events`.
    fn rr_node_with_events(events: &[String]) -> String {
        format!(
            r#"{{"number": 1, "title": "t", "isDraft": false, "updatedAt": "2026-10-01T00:00:00Z", "author": null,
                "createdAt": "2026-09-01T00:00:00Z",
                "timelineItems": {{"nodes": [{}]}},
                "repository": {{"owner": {{"login": "o"}}, "name": "r0"}}}}"#,
            events.join(",")
        )
    }

    fn requested_at_of(events: &[String]) -> String {
        let json = format!(
            r#"{{"data": {{"viewer": {{"login": "Me"}}, "r0": {{"issueCount": 1, "nodes": [{}]}}}}}}"#,
            rr_node_with_events(events)
        );
        let response: GraphqlResponse = serde_json::from_str(&json).expect("parse");
        let result = parse_review_requests_response(&response, 1, &repo_pairs(1)).expect("ok");
        result.items[0].requested_at.clone()
    }

    #[test]
    fn requested_at_is_the_newest_event_for_the_viewer_or_a_team() {
        // Mine (case-insensitive login), newest of two.
        assert_eq!(
            requested_at_of(&[
                rr_event("2026-09-10T00:00:00Z", &user("me")),
                rr_event("2026-09-20T00:00:00Z", &user("ME")),
            ]),
            "2026-09-20T00:00:00Z"
        );
        // Someone else's request is not counted, even if newer.
        assert_eq!(
            requested_at_of(&[
                rr_event("2026-09-10T00:00:00Z", &user("me")),
                rr_event("2026-09-25T00:00:00Z", &user("other")),
            ]),
            "2026-09-10T00:00:00Z"
        );
        // A team is counted without a membership check.
        assert_eq!(
            requested_at_of(&[
                rr_event("2026-09-10T00:00:00Z", &user("me")),
                rr_event(
                    "2026-09-12T00:00:00Z",
                    r#"{"__typename": "Team", "slug": "core"}"#
                ),
            ]),
            "2026-09-12T00:00:00Z"
        );
    }

    fn row_of(viewer: Option<&str>, node: &str) -> ReviewRequestRow {
        let viewer = viewer.map_or(String::new(), |v| {
            format!(r#""viewer": {{"login": "{v}"}}, "#)
        });
        let json =
            format!(r#"{{"data": {{{viewer}"r0": {{"issueCount": 1, "nodes": [{node}]}}}}}}"#);
        let response: GraphqlResponse = serde_json::from_str(&json).expect("parse");
        let mut result = parse_review_requests_response(&response, 1, &repo_pairs(1)).expect("ok");
        result.items.remove(0)
    }

    #[test]
    fn personal_requested_at_counts_only_the_viewer_not_teams_and_has_no_fallback() {
        let team = r#"{"__typename": "Team", "slug": "core"}"#;
        let node = |events: &[String]| rr_node_with_events(events);
        // Newest of the viewer's own (case-insensitive), a newer team and
        // another user's request do not count.
        let row = row_of(
            Some("Me"),
            &node(&[
                rr_event("2026-09-10T00:00:00Z", &user("me")),
                rr_event("2026-09-20T00:00:00Z", &user("ME")),
                rr_event("2026-09-22T00:00:00Z", team),
                rr_event("2026-09-24T00:00:00Z", &user("other")),
            ]),
        );
        assert_eq!(
            row.personal_requested_at.as_deref(),
            Some("2026-09-20T00:00:00Z")
        );
        // §34's requested_at still counts the team.
        assert_eq!(row.requested_at, "2026-09-22T00:00:00Z");
        // Only a team: no personal request (and no fallback to createdAt).
        let row = row_of(Some("me"), &node(&[rr_event("2026-09-12T00:00:00Z", team)]));
        assert_eq!(row.personal_requested_at, None);
        // No events at all.
        assert_eq!(row_of(Some("me"), &node(&[])).personal_requested_at, None);
        // Unknown viewer.
        let row = row_of(
            None,
            &node(&[rr_event("2026-09-10T00:00:00Z", &user("me"))]),
        );
        assert_eq!(row.personal_requested_at, None);
    }

    #[test]
    fn head_and_base_of_a_review_request_are_read_when_present() {
        let node = rr_node_with_events(&[]);
        let absent = row_of(Some("me"), &node);
        assert_eq!((absent.head_sha, absent.base_ref_name), (None, None));
        let with = node.replacen(
            r#""isDraft": false,"#,
            r#""isDraft": false, "headRefOid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "baseRefName": "release/1.0","#,
            1,
        );
        let row = row_of(Some("me"), &with);
        assert_eq!(
            row.head_sha.as_ref().map(|s| s.as_ref()),
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        );
        assert_eq!(row.base_ref_name.as_deref(), Some("release/1.0"));
        // Not a sha: dropped, the row stays.
        let bad = node.replacen(
            r#""isDraft": false,"#,
            r#""isDraft": false, "headRefOid": "zzz","#,
            1,
        );
        assert_eq!(row_of(Some("me"), &bad).head_sha, None);
    }

    #[test]
    fn the_review_request_document_selects_the_head_and_the_base() {
        let document = review_requests_graphql(1);
        assert!(document.contains("headRefOid baseRefName"));
    }

    #[test]
    fn is_cross_repository_is_read_and_defaults_to_the_safe_side() {
        let node = rr_node_with_events(&[]);
        // Absent: a fork, so no slot is handed over.
        assert!(row_of(Some("me"), &node).is_cross_repository);
        let same = node.replacen(
            r#""isDraft": false,"#,
            r#""isDraft": false, "isCrossRepository": false,"#,
            1,
        );
        assert!(!row_of(Some("me"), &same).is_cross_repository);
    }

    #[test]
    fn without_a_viewer_only_teams_are_counted() {
        let json = format!(
            r#"{{"data": {{"r0": {{"issueCount": 1, "nodes": [{}]}}}}}}"#,
            rr_node_with_events(&[
                rr_event("2026-09-10T00:00:00Z", &user("me")),
                rr_event(
                    "2026-09-12T00:00:00Z",
                    r#"{"__typename": "Team", "slug": "core"}"#
                ),
                rr_event("2026-09-14T00:00:00Z", &user("")),
            ])
        );
        let response: GraphqlResponse = serde_json::from_str(&json).expect("parse");
        let result = parse_review_requests_response(&response, 1, &repo_pairs(1)).expect("ok");
        assert_eq!(result.items[0].requested_at, "2026-09-12T00:00:00Z");
    }

    #[test]
    fn a_row_without_created_at_is_dropped_and_flags_truncation() {
        let json = format!(
            r#"{{"data": {{"viewer": {{"login": "me"}}, "r0": {{"issueCount": 1, "nodes": [{}]}}}}}}"#,
            rr_node(1, "2026-10-01T00:00:00Z", "o", "r0", "null")
                .replace(r#""createdAt": "2026-09-01T00:00:00Z", "#, "")
        );
        let response: GraphqlResponse = serde_json::from_str(&json).expect("parse");
        let result = parse_review_requests_response(&response, 1, &repo_pairs(1)).expect("ok");
        assert!(result.items.is_empty());
        assert!(result.truncated);
    }

    #[test]
    fn requested_at_falls_back_to_the_pr_creation_time() {
        assert_eq!(requested_at_of(&[]), "2026-09-01T00:00:00Z");
        // Only others', a Mannequin, a Bot, a null reviewer: none count.
        assert_eq!(
            requested_at_of(&[
                rr_event("2026-09-10T00:00:00Z", &user("other")),
                rr_event("2026-09-11T00:00:00Z", r#"{"__typename": "Mannequin"}"#),
                rr_event("2026-09-12T00:00:00Z", r#"{"__typename": "Bot"}"#),
                rr_event("2026-09-13T00:00:00Z", "null"),
            ]),
            "2026-09-01T00:00:00Z"
        );
    }

    #[test]
    fn requested_at_compares_instants_not_text() {
        // ".5Z" sorts before "Z" as text but is the later instant.
        assert_eq!(
            requested_at_of(&[
                rr_event("2026-09-10T00:00:00Z", &user("me")),
                rr_event("2026-09-10T00:00:00.5Z", &user("me")),
            ]),
            "2026-09-10T00:00:00.5Z"
        );
    }

    #[test]
    fn parse_review_requests_response_flags_a_cut_search() {
        let alice = r#"{"login": "alice", "avatarUrl": "https://a"}"#;
        let node = |n| rr_node(n, "2026-10-01T00:00:00Z", "o", "r0", alice);
        let parse = |count: u32, nodes: String| {
            let json =
                format!(r#"{{"data": {{"r0": {{"issueCount": {count}, "nodes": [{nodes}]}}}}}}"#);
            let response: GraphqlResponse = serde_json::from_str(&json).expect("parse");
            parse_review_requests_response(&response, 1, &repo_pairs(1)).expect("ok")
        };
        assert!(!parse(2, format!("{},{}", node(1), node(2))).truncated);
        assert!(!parse(0, String::new()).truncated);
        // Cut at first: 50 (count above the rows read).
        assert!(parse(87, format!("{},{}", node(1), node(2))).truncated);
        // A null element makes the rows fewer than the count: safe side.
        assert!(parse(2, format!("{},null", node(1))).truncated);
        // A row of an unregistered repo is dropped: also not the whole set.
        let stranger = rr_node(3, "2026-10-01T00:00:00Z", "x", "y", alice);
        assert!(parse(2, format!("{},{stranger}", node(1))).truncated);
    }

    fn rr_node(number: u64, updated_at: &str, owner: &str, name: &str, author: &str) -> String {
        format!(
            r#"{{"number": {number}, "title": "PR {number}", "isDraft": false, "updatedAt": "{updated_at}", "createdAt": "2026-09-01T00:00:00Z", "author": {author}, "repository": {{"owner": {{"login": "{owner}"}}, "name": "{name}"}}}}"#
        )
    }

    #[test]
    fn parse_review_requests_response_merges_sorts_and_sums_totals() {
        let alice = r#"{"login": "alice", "avatarUrl": "https://a"}"#;
        let json = format!(
            r#"{{"data": {{
                "r0": {{"issueCount": 60, "nodes": [{}, {}]}},
                "r1": {{"issueCount": 1, "nodes": [{}]}}
            }}}}"#,
            rr_node(1, "2026-10-01T00:00:00Z", "o", "r0", alice),
            rr_node(2, "2026-10-03T00:00:00Z", "o", "r1", "null"),
            rr_node(3, "2026-10-02T00:00:00Z", "o", "r10", alice),
        );
        let response: GraphqlResponse = serde_json::from_str(&json).expect("parse");
        let result = parse_review_requests_response(&response, 2, &repo_pairs(11)).expect("ok");
        assert_eq!(result.total, 61);
        let order: Vec<(u64, usize)> = result
            .items
            .iter()
            .map(|r| (r.pull_request.number, r.repo_index))
            .collect();
        assert_eq!(order, vec![(2, 1), (3, 10), (1, 0)]);
        assert_eq!(result.items[0].pull_request.author, None);
        assert_eq!(
            result.items[1].pull_request.author,
            Some(PullRequestListAuthor {
                login: "alice".to_string(),
                avatar_url: "https://a".to_string(),
            })
        );
    }

    #[test]
    fn parse_review_requests_response_matches_repos_case_insensitively_and_drops_unregistered() {
        let json = format!(
            r#"{{"data": {{"r0": {{"issueCount": 3, "nodes": [{}, {}, null]}}}}}}"#,
            rr_node(1, "2026-10-01T00:00:00Z", "NOI", "Serpiff", "null"),
            rr_node(2, "2026-10-02T00:00:00Z", "someone", "else", "null"),
        );
        let response: GraphqlResponse = serde_json::from_str(&json).expect("parse");
        let repos = vec![("noi".to_string(), "serpiff".to_string())];
        let result = parse_review_requests_response(&response, 1, &repos).expect("ok");
        assert_eq!(result.items.len(), 1);
        assert_eq!(result.items[0].pull_request.number, 1);
        assert_eq!(result.items[0].repo_index, 0);
        // `total` is GitHub's count, including the dropped row.
        assert_eq!(result.total, 3);
    }

    #[test]
    fn parse_review_requests_response_502s_when_data_is_null() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": null, "errors": [{"path": [], "message": "API rate limit exceeded"}]}"#,
        )
        .expect("parse");
        match parse_review_requests_response(&response, 1, &repo_pairs(1)) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 502);
                assert_eq!(message, "API rate limit exceeded");
            }
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    #[test]
    fn dedup_repos_collapses_case_insensitive_repeats_before_chunking() {
        let mut repos = repo_pairs(10);
        repos.push(("O".to_string(), "R3".to_string())); // same as o/r3
        repos.push(("o".to_string(), "r0".to_string())); // exact repeat
        assert_eq!(repos.len(), 12);
        let unique = dedup_repos(&repos);
        assert_eq!(unique, repo_pairs(10));
        let queries = review_request_search_queries(&unique);
        assert_eq!(queries.len(), 1);
        assert_eq!(queries[0].matches("repo:").count(), 10);
    }

    #[test]
    fn pull_request_picker_query_is_unchanged_by_the_shared_fields() {
        let field = "number title isDraft updatedAt author{login avatarUrl} state merged reviewDecision labels(first: 10){ totalCount nodes{ name color } }";
        let expected = format!(
            "\nquery($rr:String!,$mine:String!,$assigned:String!){{\n  requested: search(query:$rr, type: ISSUE, first: 20){{ issueCount nodes{{ ... on PullRequest {{ {field} }} }} }}\n  mine: search(query:$mine, type: ISSUE, first: 20){{ issueCount nodes{{ ... on PullRequest {{ {field} }} }} }}\n  assigned: search(query:$assigned, type: ISSUE, first: 20){{ issueCount nodes{{ ... on PullRequest {{ {field} }} }} }}\n}}"
        );
        assert_eq!(PULL_REQUEST_PICKER_QUERY, expected);
    }

    #[test]
    fn parse_review_requests_response_502s_with_the_first_error_when_an_alias_is_missing() {
        for r1 in [r#""r1": null,"#, ""] {
            let json = format!(
                r#"{{"data": {{"r0": {{"issueCount": 0, "nodes": []}}, {r1} "x": 1}}, "errors": [{{"path": [], "message": "first"}}, {{"path": [], "message": "second"}}]}}"#
            );
            let response: GraphqlResponse = serde_json::from_str(&json).expect("parse");
            match parse_review_requests_response(&response, 2, &repo_pairs(11)) {
                Err(Error::Github { status, message }) => {
                    assert_eq!(status, 502);
                    assert_eq!(message, "first");
                }
                other => panic!("expected Github(502), got {other:?}"),
            }
        }
    }

    #[test]
    fn parse_review_requests_response_drops_a_node_without_repository_but_counts_it() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"r0": {"issueCount": 1, "nodes": [
                {"number": 1, "title": "t", "isDraft": false, "updatedAt": "2026-10-01T00:00:00Z", "author": null}
            ]}}}"#,
        )
        .expect("parse");
        let result = parse_review_requests_response(&response, 1, &repo_pairs(1)).expect("ok");
        assert!(result.items.is_empty());
        assert_eq!(result.total, 1);
    }

    #[tokio::test]
    async fn review_requests_at_does_not_call_github_without_repos() {
        // An unroutable URL: any request would fail.
        let result = review_requests_at("http://127.0.0.1:1/graphql", "t", &[])
            .await
            .expect("ok without a request");
        assert!(result.items.is_empty());
        assert_eq!(result.total, 0);
    }

    // -- parse_pull_request_picker_response (Issue #81) ---------------------

    #[test]
    fn parse_pull_request_picker_response_parses_all_groups() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {
                "requested": {"issueCount": 1, "nodes": [
                    {"number": 1, "title": "Fix the thing", "isDraft": false, "updatedAt": "2026-09-20T00:00:00Z", "author": {"login": "alice", "avatarUrl": "https://a"}}
                ]},
                "mine": {"issueCount": 87, "nodes": [
                    {"number": 2, "title": "WIP: feature", "isDraft": true, "updatedAt": "2026-09-21T00:00:00Z", "author": {"login": "noi", "avatarUrl": "https://b"}}
                ]},
                "assigned": {"issueCount": 31, "nodes": [
                    {"number": 3, "title": "Assigned to me", "isDraft": false, "updatedAt": "2026-09-19T00:00:00Z", "author": {"login": "bob", "avatarUrl": "https://c"}}
                ]}
            }}"#,
        )
        .expect("parse response");
        let lists = parse_pull_request_picker_response(&response).expect("ok");

        assert_eq!(lists.review_requested.len(), 1);
        assert_eq!(lists.review_requested_total, 1);
        assert_eq!(lists.review_requested[0].number, 1);
        assert_eq!(lists.review_requested[0].title, "Fix the thing");
        assert!(!lists.review_requested[0].draft);
        assert_eq!(lists.review_requested[0].updated_at, "2026-09-20T00:00:00Z");
        assert_eq!(
            lists.review_requested[0].author,
            Some(PullRequestListAuthor {
                login: "alice".to_string(),
                avatar_url: "https://a".to_string(),
            })
        );

        assert_eq!(lists.yours.len(), 1);
        // `issueCount` (87) staying well above the one node actually
        // returned is exactly the "truncated" shape (`first: 20` capped it
        // in practice; this fixture just uses a smaller number of nodes to
        // keep the JSON short) that the picker's section label reads off.
        assert_eq!(lists.yours_total, 87);
        assert_eq!(lists.yours[0].number, 2);
        assert!(
            lists.yours[0].draft,
            "draft flag must be kept, not sorted away"
        );

        assert_eq!(lists.assigned.len(), 1);
        assert_eq!(lists.assigned_total, 31);
        assert_eq!(lists.assigned[0].number, 3);
        assert_eq!(lists.assigned[0].title, "Assigned to me");
    }

    #[test]
    fn parse_pull_request_picker_response_handles_an_empty_group() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {
                "requested": {"issueCount": 0, "nodes": []},
                "mine": {"issueCount": 1, "nodes": [
                    {"number": 5, "title": "Solo work", "isDraft": false, "updatedAt": "2026-09-21T00:00:00Z", "author": {"login": "noi", "avatarUrl": "https://b"}}
                ]},
                "assigned": {"issueCount": 0, "nodes": []}
            }}"#,
        )
        .expect("parse response");
        let lists = parse_pull_request_picker_response(&response).expect("ok");
        assert!(lists.review_requested.is_empty());
        assert_eq!(lists.review_requested_total, 0);
        assert_eq!(lists.yours.len(), 1);
        assert!(lists.assigned.is_empty());
        assert_eq!(lists.assigned_total, 0);
    }

    #[test]
    fn parse_pull_request_picker_response_treats_a_null_author_as_none() {
        // A deleted GitHub account: `author` resolves to `null`, unlike
        // `ThreadAuthor`'s "ghost" convention (see `PullRequestListAuthor`'s
        // own doc) — this is simply `None`.
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {
                "requested": {"issueCount": 0, "nodes": []},
                "mine": {"issueCount": 1, "nodes": [
                    {"number": 7, "title": "Orphaned", "isDraft": false, "updatedAt": "2026-09-21T00:00:00Z", "author": null}
                ]},
                "assigned": {"issueCount": 0, "nodes": []}
            }}"#,
        )
        .expect("parse response");
        let lists = parse_pull_request_picker_response(&response).expect("ok");
        assert_eq!(lists.yours[0].author, None);
    }

    #[test]
    fn parse_pull_request_picker_response_drops_a_null_node_and_keeps_the_rest() {
        // GitHub's schema marks both `nodes` and its elements nullable
        // (docs/github-api.md §5) — a `null` entry (GitHub couldn't resolve
        // that hit) must not 502 the whole response, unlike before this was
        // `Vec<RawPrSearchNode>` rather than `Vec<Option<RawPrSearchNode>>`.
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {
                "requested": {"issueCount": 0, "nodes": []},
                "mine": {"issueCount": 2, "nodes": [
                    null,
                    {"number": 9, "title": "Survives", "isDraft": false, "updatedAt": "2026-09-21T00:00:00Z", "author": null}
                ]},
                "assigned": {"issueCount": 0, "nodes": []}
            }}"#,
        )
        .expect("parse response");
        let lists = parse_pull_request_picker_response(&response).expect("ok");
        assert_eq!(lists.yours.len(), 1);
        assert_eq!(lists.yours[0].number, 9);
    }

    #[test]
    fn parse_pull_request_picker_response_502s_when_data_is_entirely_null() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": null, "errors": [{"path": [], "message": "API rate limit exceeded"}]}"#,
        )
        .expect("parse response");
        match parse_pull_request_picker_response(&response) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 502);
                assert_eq!(message, "API rate limit exceeded");
            }
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    #[test]
    fn assemble_pr_search_nodes_drops_a_node_that_never_matched_the_pull_request_fragment() {
        // Defensive: a `search` result that isn't actually a `PullRequest`
        // (shouldn't happen given `is:pr`, but the inline fragment simply
        // leaves every field `None` rather than erroring if it ever does).
        // Also covers a `None` element outright (a literal `null` node —
        // see `RawPrSearchConnection::nodes`'s own doc): both must be
        // dropped, not just the off-fragment case.
        let nodes = vec![
            Some(RawPrSearchNode {
                number: Some(9),
                title: Some("Real PR".to_string()),
                is_draft: Some(false),
                updated_at: Some("2026-09-21T00:00:00Z".to_string()),
                author: None,
                state: None,
                merged: None,
                review_decision: None,
                labels: None,
                repository: None,
                created_at: None,
                is_cross_repository: None,
                timeline_items: None,
                head_ref_oid: None,
                base_ref_name: None,
            }),
            Some(RawPrSearchNode {
                number: None,
                title: None,
                is_draft: None,
                updated_at: None,
                author: None,
                state: None,
                merged: None,
                review_decision: None,
                labels: None,
                repository: None,
                created_at: None,
                is_cross_repository: None,
                timeline_items: None,
                head_ref_oid: None,
                base_ref_name: None,
            }),
            None,
        ];
        let summaries = assemble_pr_search_nodes(nodes);
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].number, 9);
    }

    // -- Git LFS (docs/design.md §2 "画像" LFS section) ----------------------

    #[test]
    fn lfs_batch_response_with_a_download_action_parses() {
        let json = r#"{
            "objects": [{
                "oid": "abc",
                "size": 123,
                "actions": {
                    "download": {
                        "href": "https://github-cloud.githubusercontent.com/x",
                        "header": { "Foo": "bar" },
                        "expires_in": 3600
                    }
                }
            }]
        }"#;
        let parsed: LfsBatchResponse = serde_json::from_str(json).expect("parse");
        let action = parse_lfs_batch_response(parsed).expect("download action");
        assert_eq!(action.href, "https://github-cloud.githubusercontent.com/x");
        assert_eq!(action.headers.get("Foo").map(String::as_str), Some("bar"));
    }

    #[test]
    fn lfs_batch_response_with_a_per_object_error_is_none() {
        let json = r#"{
            "objects": [{
                "oid": "abc",
                "size": 123,
                "error": { "code": 404, "message": "Object does not exist on the server" }
            }]
        }"#;
        let parsed: LfsBatchResponse = serde_json::from_str(json).expect("parse");
        assert_eq!(parse_lfs_batch_response(parsed), None);
    }

    #[test]
    fn lfs_batch_response_with_no_objects_is_none() {
        let parsed: LfsBatchResponse = serde_json::from_str(r#"{"objects":[]}"#).expect("parse");
        assert_eq!(parse_lfs_batch_response(parsed), None);
    }

    #[test]
    fn lfs_batch_response_with_no_download_action_is_none() {
        let json = r#"{"objects":[{"oid":"abc","size":1,"actions":{}}]}"#;
        let parsed: LfsBatchResponse = serde_json::from_str(json).expect("parse");
        assert_eq!(parse_lfs_batch_response(parsed), None);
    }

    #[test]
    fn branch_ref_url_keeps_slashes_and_escapes_the_rest() {
        assert_eq!(
            branch_ref_url("http://h", "o", "r", "feature/x y#1"),
            "http://h/repos/o/r/git/ref/heads/feature/x%20y%231"
        );
    }

    #[tokio::test]
    async fn get_branch_tip_reads_the_object_sha() {
        let sha = "a".repeat(40);
        let body =
            format!(r#"{{"ref":"refs/heads/main","object":{{"sha":"{sha}","type":"commit"}}}}"#);
        let base = spawn_one_shot_http_server(200, "application/json", body.into_bytes()).await;
        let tip = get_branch_tip_at(&base, "tok", "o", "r", "main").await;
        assert_eq!(tip.expect("ok"), Some(sha.parse().unwrap()));
    }

    #[tokio::test]
    async fn get_branch_tip_is_none_for_a_missing_branch() {
        let base = spawn_one_shot_http_server(
            404,
            "application/json",
            br#"{"message":"Not Found"}"#.to_vec(),
        )
        .await;
        let tip = get_branch_tip_at(&base, "tok", "o", "r", "gone").await;
        assert_eq!(tip.expect("ok"), None);
    }

    #[tokio::test]
    async fn get_branch_tip_reports_other_errors() {
        let base = spawn_one_shot_http_server(
            403,
            "application/json",
            br#"{"message":"rate limit"}"#.to_vec(),
        )
        .await;
        let err = get_branch_tip_at(&base, "tok", "o", "r", "main")
            .await
            .expect_err("error");
        assert!(matches!(err, Error::Github { status: 403, .. }), "{err:?}");
    }

    #[tokio::test]
    async fn a_plain_text_503_message_has_no_trailing_newline() {
        let base =
            spawn_one_shot_http_server(503, "text/plain", b"Service Unavailable\n".to_vec()).await;
        let err = get_branch_tip_at(&base, "tok", "o", "r", "main")
            .await
            .expect_err("error");
        match &err {
            Error::Github {
                status: 503,
                message,
            } => assert_eq!(message, "Service Unavailable"),
            other => panic!("expected a 503 Github error, got {other:?}"),
        }
        assert!(!err.to_string().ends_with('\n'), "{err}");
    }

    // -- A minimal one-request-per-connection HTTP mock server ------------
    //
    // This crate has no other over-the-network test infrastructure (every
    // other `_at` function above is instead exercised by feeding a
    // hand-built `GraphqlResponse`/JSON straight to its pure parsing
    // step — see e.g. `parse_pull_request_viewed_state_page`'s own tests).
    // LFS needs a REAL round trip because `download_lfs_object` doesn't go
    // through `graphql_at` at all (it fetches a plain, non-GitHub URL) —
    // so `lfs_batch_download_at`/`download_lfs_object` are exercised here
    // against actual sockets instead. Good enough for these tests only:
    // one connection, one request, a fixed canned response, no keep-alive.

    /// Starts a background task that accepts exactly one TCP connection on
    /// an OS-assigned loopback port, reads (and discards) one HTTP request
    /// from it, writes back `status`/`content_type`/`body`, and closes.
    /// Returns the `http://127.0.0.1:<port>` base URL to hit it at.
    async fn spawn_one_shot_http_server(
        status: u16,
        content_type: &'static str,
        body: Vec<u8>,
    ) -> String {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock server");
        let addr = listener.local_addr().expect("local_addr");
        tokio::spawn(async move {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            read_one_http_request(&mut stream).await;
            let response = format!(
                "HTTP/1.1 {status} status\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.write_all(&body).await;
            let _ = stream.shutdown().await;
        });
        format!("http://{addr}")
    }

    /// Like [`spawn_one_shot_http_server`], but sends NO `Content-Length`
    /// header at all (review N4) — the response body is "close-delimited"
    /// (its end is the connection closing, not a declared length or
    /// chunked framing), which is exactly the shape `read_bounded_body`'s
    /// `Content-Length` precheck can't see coming and has to fall back to
    /// its chunk-by-chunk running total for. `sent_body` (a PREFIX of
    /// whatever a real object/response would have been) is all this ever
    /// writes before closing the connection — simulating a transfer cut
    /// off mid-read, never the caller's own declared/expected size.
    async fn spawn_one_shot_http_server_no_content_length(
        status: u16,
        content_type: &'static str,
        sent_body: Vec<u8>,
    ) -> String {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock server");
        let addr = listener.local_addr().expect("local_addr");
        tokio::spawn(async move {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            read_one_http_request_no_content_length_body(&mut stream).await;
            let response = format!(
                "HTTP/1.1 {status} status\r\nContent-Type: {content_type}\r\nConnection: close\r\n\r\n"
            );
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.write_all(&sent_body).await;
            // Closing (not just flushing) is what makes this body
            // "close-delimited" and cut off, rather than merely slow —
            // the client sees EOF right after `sent_body`, never the rest
            // of whatever a real object this size would have contained.
            let _ = stream.shutdown().await;
        });
        format!("http://{addr}")
    }

    /// Reads one HTTP/1.1 request's headers only (this mock never sends a
    /// body of its own, and every caller here is either a bodyless GET or a
    /// small POST whose body this test doesn't need to inspect — draining
    /// it isn't necessary for the client to get a response, unlike
    /// [`read_one_http_request`]'s own `Content-Length`-aware drain, which
    /// exists for the OTHER mock server because a slow/absent drain there
    /// could desync a request pipelined behind it on a reused connection;
    /// these tests never reuse a connection).
    async fn read_one_http_request_no_content_length_body(stream: &mut tokio::net::TcpStream) {
        use tokio::io::AsyncReadExt;
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => n,
            };
            buf.extend_from_slice(&chunk[..n]);
            if find_subslice(&buf, b"\r\n\r\n").is_some() {
                return;
            }
        }
    }

    /// Reads one HTTP/1.1 request off `stream` far enough to safely send a
    /// response back (headers, plus its body if `Content-Length` says
    /// there is one) — never parsed beyond that; these tests only care
    /// about the RESPONSE side, routing is handled by giving each mock
    /// server its own single canned response instead of dispatching on the
    /// request's method/path.
    async fn read_one_http_request(stream: &mut tokio::net::TcpStream) {
        use tokio::io::AsyncReadExt;
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let header_end = loop {
            let n = match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => n,
            };
            buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let headers = String::from_utf8_lossy(&buf[..header_end]);
        let content_length: usize = headers
            .lines()
            .find_map(|line| {
                line.to_ascii_lowercase()
                    .strip_prefix("content-length:")
                    .map(str::trim)
                    .and_then(|v| v.trim().parse().ok())
            })
            .unwrap_or(0);
        while buf.len() < header_end + content_length {
            let n = match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => n,
            };
            buf.extend_from_slice(&chunk[..n]);
        }
    }

    fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
        haystack.windows(needle.len()).position(|w| w == needle)
    }

    #[tokio::test]
    async fn lfs_batch_download_at_returns_the_download_action_on_success() {
        let body = serde_json::json!({
            "objects": [{
                "oid": "abc123",
                "size": 11,
                "actions": { "download": { "href": "https://example.invalid/objects/abc123" } }
            }]
        })
        .to_string();
        let base =
            spawn_one_shot_http_server(200, "application/vnd.git-lfs+json", body.into_bytes())
                .await;

        let action = lfs_batch_download_at(&base, "tok", "o", "r", "abc123", 11)
            .await
            .expect("request succeeds")
            .expect("object resolves");
        assert_eq!(action.href, "https://example.invalid/objects/abc123");
    }

    #[tokio::test]
    async fn lfs_batch_download_at_returns_none_for_a_per_object_404() {
        let body = serde_json::json!({
            "objects": [{
                "oid": "missing",
                "size": 5,
                "error": { "code": 404, "message": "Object does not exist on the server" }
            }]
        })
        .to_string();
        let base =
            spawn_one_shot_http_server(200, "application/vnd.git-lfs+json", body.into_bytes())
                .await;

        let result = lfs_batch_download_at(&base, "tok", "o", "r", "missing", 5)
            .await
            .expect("request succeeds");
        assert_eq!(result, None);
    }

    #[tokio::test]
    async fn lfs_batch_download_at_propagates_a_401() {
        let base = spawn_one_shot_http_server(401, "application/json", b"{}".to_vec()).await;

        match lfs_batch_download_at(&base, "bad-token", "o", "r", "abc", 1).await {
            Err(Error::Github { status: 401, .. }) => {}
            other => panic!("expected Github(401), got {other:?}"),
        }
    }

    #[tokio::test]
    async fn download_lfs_object_fetches_the_hrefs_bytes() {
        let base =
            spawn_one_shot_http_server(200, "image/png", b"the real object bytes".to_vec()).await;
        let action = LfsDownloadAction {
            href: base,
            headers: std::collections::HashMap::new(),
        };
        let bytes = download_lfs_object(&action, "the real object bytes".len() as u64)
            .await
            .expect("download");
        assert_eq!(bytes, b"the real object bytes");
    }

    #[tokio::test]
    async fn download_lfs_object_propagates_a_non_success_status() {
        let base = spawn_one_shot_http_server(404, "text/plain", b"not found".to_vec()).await;
        let action = LfsDownloadAction {
            href: base,
            headers: std::collections::HashMap::new(),
        };
        match download_lfs_object(&action, 9).await {
            Err(Error::Github { status: 404, .. }) => {}
            other => panic!("expected Github(404), got {other:?}"),
        }
    }

    /// Review m1: the server sends more bytes than the pointer's own `size`
    /// claimed — the download must error rather than silently accept
    /// (and, upstream of this function, ever get handed to
    /// `crate::lfs::verify_object` or cached) the oversized body. The mock
    /// server always sends a real `Content-Length` matching the actual
    /// body, so this specifically exercises `read_bounded_body`'s
    /// Content-Length precheck; the running-total check during chunked
    /// reads is defense in depth for a server that lies about or omits
    /// that header.
    #[tokio::test]
    async fn download_lfs_object_rejects_a_body_larger_than_the_expected_size() {
        let base =
            spawn_one_shot_http_server(200, "image/png", b"this body is too long".to_vec()).await;
        let action = LfsDownloadAction {
            href: base,
            headers: std::collections::HashMap::new(),
        };
        // Claim a smaller size than the 22 bytes the server actually sends.
        match download_lfs_object(&action, 10).await {
            Err(Error::Github { status: 502, .. }) => {}
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    #[tokio::test]
    async fn lfs_batch_then_download_round_trip_and_verify() {
        // The full happy path: batch resolves a download href, downloading
        // it gets the real bytes back, and they verify against the oid/size
        // that started the request — mirrors what
        // `SessionService::image_blob`'s caller does end to end.
        let real_bytes = b"round trip lfs object bytes";
        let oid_hex = {
            use sha2::{Digest, Sha256};
            Sha256::digest(real_bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        };
        let oid = crate::lfs::LfsOid::parse(&oid_hex).expect("valid test oid");

        let download_base = spawn_one_shot_http_server(200, "image/png", real_bytes.to_vec()).await;
        let batch_body = serde_json::json!({
            "objects": [{
                "oid": oid_hex,
                "size": real_bytes.len(),
                "actions": { "download": { "href": download_base } }
            }]
        })
        .to_string();
        let batch_base = spawn_one_shot_http_server(
            200,
            "application/vnd.git-lfs+json",
            batch_body.into_bytes(),
        )
        .await;

        let action = lfs_batch_download_at(
            &batch_base,
            "tok",
            "o",
            "r",
            &oid_hex,
            real_bytes.len() as u64,
        )
        .await
        .expect("batch request")
        .expect("resolves to a download action");
        let downloaded = download_lfs_object(&action, real_bytes.len() as u64)
            .await
            .expect("download");
        assert_eq!(downloaded, real_bytes);
        assert!(crate::lfs::verify_object(
            &downloaded,
            &oid,
            real_bytes.len() as u64
        ));

        // A tampered/corrupted download must NOT verify — this is the
        // "sha mismatch is rejected" case, checked at the same
        // `crate::lfs::verify_object` boundary `SessionService::image_blob`'s
        // caller uses before ever trusting or caching a download.
        let mut corrupted = downloaded.clone();
        corrupted[0] ^= 0xff;
        assert!(!crate::lfs::verify_object(
            &corrupted,
            &oid,
            real_bytes.len() as u64
        ));
    }

    /// Review m1: the LFS batch response itself is bounded — a server that
    /// streams more than `MAX_LFS_BATCH_RESPONSE_BYTES` must error rather
    /// than have this crate buffer an unbounded body.
    #[tokio::test]
    async fn lfs_batch_download_at_rejects_an_oversized_response_body() {
        let oversized = vec![b' '; MAX_LFS_BATCH_RESPONSE_BYTES as usize + 1];
        let base = spawn_one_shot_http_server(200, "application/vnd.git-lfs+json", oversized).await;

        match lfs_batch_download_at(&base, "tok", "o", "r", "abc", 1).await {
            Err(Error::Github { status: 502, .. }) => {}
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    /// Review N4: a download response with NO `Content-Length` at all
    /// (close-delimited framing — `read_bounded_body`'s own precheck can't
    /// see this one coming) that's cut off mid-transfer. This never
    /// surfaces as an `Err` from `download_lfs_object` itself — the running
    /// total never exceeds `expected_size` (it's LESS than it), and a
    /// close-delimited body's own end-of-body IS the connection closing, so
    /// there's nothing here for `read_bounded_body` to treat as abnormal.
    /// The truncated result is exactly what it looks like: fewer bytes than
    /// `expected_size` — catching that is `crate::lfs::verify_object`'s job
    /// (its own length check), one layer up, not this function's.
    #[tokio::test]
    async fn download_lfs_object_with_no_content_length_returns_whatever_arrived_before_cutoff() {
        let full_object =
            b"the complete object would be this long, but the connection closes early";
        let sent_prefix = &full_object[..20];
        let base =
            spawn_one_shot_http_server_no_content_length(200, "image/png", sent_prefix.to_vec())
                .await;
        let action = LfsDownloadAction {
            href: base,
            headers: std::collections::HashMap::new(),
        };

        let bytes = download_lfs_object(&action, full_object.len() as u64)
            .await
            .expect("a close-delimited cutoff is not itself an error");
        assert_eq!(
            bytes, sent_prefix,
            "only the bytes actually sent before the cutoff"
        );
        assert!(
            (bytes.len() as u64) < full_object.len() as u64,
            "sanity: this must actually be a truncated download for the test to mean anything"
        );
    }

    /// Review N4: same close-delimited-and-cut-off shape as the download
    /// test above, but for the BATCH response — here the truncation DOES
    /// surface as an error, because the partial bytes are no longer valid
    /// JSON once `serde_json::from_slice` gets to them.
    #[tokio::test]
    async fn lfs_batch_download_at_with_no_content_length_cut_off_mid_json_is_malformed() {
        let full_json = serde_json::json!({
            "objects": [{ "oid": "abc123", "size": 11, "actions": { "download": { "href": "https://example.invalid/x" } } }]
        })
        .to_string()
        .into_bytes();
        // Cut well before the JSON object closes.
        let truncated = full_json[..full_json.len() / 2].to_vec();
        let base = spawn_one_shot_http_server_no_content_length(
            200,
            "application/vnd.git-lfs+json",
            truncated,
        )
        .await;

        match lfs_batch_download_at(&base, "tok", "o", "r", "abc123", 11).await {
            Err(Error::Github {
                status: 502,
                message,
            }) => {
                assert!(message.contains("malformed"), "message was: {message:?}");
            }
            other => panic!("expected Github(502) for malformed/truncated JSON, got {other:?}"),
        }
    }

    /// Review M2: the non-success-status error path also bounds what it
    /// reads (`read_bounded_error_body`) — an oversized error body must not
    /// be buffered in full; this drops to an empty message instead of
    /// propagating a "body too big" error that would shadow the real
    /// (already-known) HTTP status.
    #[tokio::test]
    async fn lfs_batch_download_at_caps_an_oversized_error_body() {
        let oversized_error_body = vec![b'e'; (MAX_LFS_ERROR_BODY_BYTES as usize) + 1];
        let base = spawn_one_shot_http_server(401, "text/plain", oversized_error_body).await;

        match lfs_batch_download_at(&base, "bad-token", "o", "r", "abc", 1).await {
            Err(Error::Github {
                status: 401,
                message,
            }) => {
                assert!(message.is_empty(), "message was: {message:?}");
            }
            other => panic!("expected Github(401) with an empty message, got {other:?}"),
        }
    }

    /// Same as the batch test above, for the download's own error path.
    #[tokio::test]
    async fn download_lfs_object_caps_an_oversized_error_body() {
        let oversized_error_body = vec![b'e'; (MAX_LFS_ERROR_BODY_BYTES as usize) + 1];
        let base = spawn_one_shot_http_server(404, "text/plain", oversized_error_body).await;
        let action = LfsDownloadAction {
            href: base,
            headers: std::collections::HashMap::new(),
        };

        match download_lfs_object(&action, 9).await {
            Err(Error::Github {
                status: 404,
                message,
            }) => {
                assert!(message.is_empty(), "message was: {message:?}");
            }
            other => panic!("expected Github(404) with an empty message, got {other:?}"),
        }
    }

    // -- Conversation (M4 段階 5, #41, docs/design.md §16 "Conversation") ----

    #[test]
    fn conversation_query_keeps_its_fields_apart() {
        // Same regression `threads_query_keeps_its_fields_apart` and friends
        // guard against.
        for pair in [
            "body createdAt author{login avatarUrl __typename}",
            "reviews(first:100, after:$reviewsAfter) @include(if:$wantReviews)",
            "id state body submittedAt author{login avatarUrl __typename} viewerDidAuthor",
            "comments(first:100, after:$commentsAfter) @include(if:$wantComments)",
            "id body createdAt author{login avatarUrl __typename} viewerDidAuthor",
        ] {
            assert!(
                PULL_REQUEST_CONVERSATION_QUERY.contains(pair),
                "query is missing {pair:?}: {PULL_REQUEST_CONVERSATION_QUERY}"
            );
        }
    }

    fn raw_conversation_review(
        id: &str,
        state: &str,
        body: &str,
        submitted_at: Option<&str>,
        author_login: Option<&str>,
        mine: bool,
    ) -> RawConversationReview {
        RawConversationReview {
            id: id.to_string(),
            state: state.to_string(),
            body: body.to_string(),
            submitted_at: submitted_at.map(|s| s.to_string()),
            author: author_login.map(|login| RawCommentAuthor {
                login: login.to_string(),
                avatar_url: format!("https://avatars.example/{login}"),
                typename: "User".to_string(),
            }),
            viewer_did_author: mine,
        }
    }

    fn raw_conversation_comment(
        id: &str,
        body: &str,
        created_at: &str,
        author_login: Option<&str>,
        mine: bool,
    ) -> RawConversationComment {
        RawConversationComment {
            id: id.to_string(),
            body: body.to_string(),
            created_at: created_at.to_string(),
            author: author_login.map(|login| RawCommentAuthor {
                login: login.to_string(),
                avatar_url: format!("https://avatars.example/{login}"),
                typename: "User".to_string(),
            }),
            viewer_did_author: mine,
        }
    }

    #[test]
    fn assemble_conversation_drops_a_pending_review() {
        // Non-blank body and a real `submitted_at` — proves PENDING's own
        // rule is what drops this, not a blank body or a missing
        // `submitted_at` incidentally producing the same empty result (an
        // unknown state would also skip down to the same output —
        // `assemble_conversation_skips_an_unknown_review_state` covers that
        // case separately).
        let reviews = vec![raw_conversation_review(
            "PRR_1",
            "PENDING",
            "not actually blank",
            Some("2026-09-28T00:00:00Z"),
            Some("noi"),
            true,
        )];
        let items = assemble_conversation(reviews, vec![]);
        assert!(items.is_empty());
    }

    #[test]
    fn assemble_conversation_keeps_a_blank_commented_review() {
        for blank in ["", "   ", "\n\t"] {
            let reviews = vec![raw_conversation_review(
                "PRR_1",
                "COMMENTED",
                blank,
                Some("2026-09-28T00:00:00Z"),
                Some("alice"),
                false,
            )];
            let items = assemble_conversation(reviews, vec![]);
            assert_eq!(items.len(), 1, "blank body {blank:?} should be kept");
            match &items[0] {
                ConversationItem::Review { state, body, .. } => {
                    assert_eq!(*state, ConversationReviewState::Commented);
                    assert_eq!(body, blank, "body must be returned as is");
                }
                other => panic!("expected a review, got {other:?}"),
            }
        }
    }

    #[test]
    fn assemble_conversation_drops_a_pending_review_with_a_blank_body() {
        let reviews = vec![raw_conversation_review(
            "PRR_1",
            "PENDING",
            "",
            Some("2026-09-28T00:00:00Z"),
            Some("noi"),
            true,
        )];
        assert!(assemble_conversation(reviews, vec![]).is_empty());
    }

    #[test]
    fn assemble_conversation_keeps_a_non_blank_commented_review() {
        let reviews = vec![raw_conversation_review(
            "PRR_1",
            "COMMENTED",
            "looks good, one nit",
            Some("2026-09-28T00:00:00Z"),
            Some("alice"),
            false,
        )];
        let items = assemble_conversation(reviews, vec![]);
        assert_eq!(items.len(), 1);
        match &items[0] {
            ConversationItem::Review { state, body, .. } => {
                assert_eq!(*state, ConversationReviewState::Commented);
                assert_eq!(body, "looks good, one nit");
            }
            other => panic!("expected a review, got {other:?}"),
        }
    }

    #[test]
    fn assemble_conversation_keeps_approved_changes_requested_and_dismissed_even_with_a_blank_body()
    {
        for (state, expected) in [
            ("APPROVED", ConversationReviewState::Approved),
            (
                "CHANGES_REQUESTED",
                ConversationReviewState::ChangesRequested,
            ),
            ("DISMISSED", ConversationReviewState::Dismissed),
        ] {
            let reviews = vec![raw_conversation_review(
                "PRR_1",
                state,
                "",
                Some("2026-09-28T00:00:00Z"),
                Some("alice"),
                false,
            )];
            let items = assemble_conversation(reviews, vec![]);
            assert_eq!(items.len(), 1, "state {state} should be kept");
            match &items[0] {
                ConversationItem::Review { state, .. } => assert_eq!(*state, expected),
                other => panic!("expected a review, got {other:?}"),
            }
        }
    }

    #[test]
    fn assemble_conversation_skips_a_kept_review_with_no_submitted_at() {
        // Defensive: shouldn't happen for anything but PENDING, but must not
        // panic or crash the whole read if it somehow does.
        let reviews = vec![raw_conversation_review(
            "PRR_1",
            "APPROVED",
            "",
            None,
            Some("alice"),
            false,
        )];
        let items = assemble_conversation(reviews, vec![]);
        assert!(items.is_empty());
    }

    #[test]
    fn assemble_conversation_skips_an_unknown_review_state() {
        let reviews = vec![raw_conversation_review(
            "PRR_1",
            "SOMETHING_NEW",
            "body",
            Some("2026-09-28T00:00:00Z"),
            Some("alice"),
            false,
        )];
        let items = assemble_conversation(reviews, vec![]);
        assert!(items.is_empty());
    }

    #[test]
    fn assemble_conversation_maps_a_null_author_to_ghost() {
        let reviews = vec![raw_conversation_review(
            "PRR_1",
            "APPROVED",
            "",
            Some("2026-09-28T00:00:00Z"),
            None,
            false,
        )];
        let items = assemble_conversation(reviews, vec![]);
        match &items[0] {
            ConversationItem::Review { author, .. } => {
                assert_eq!(author.login, "ghost");
                assert_eq!(author.avatar_url, "");
            }
            other => panic!("expected a review, got {other:?}"),
        }
    }

    #[test]
    fn assemble_conversation_marks_a_bot_comment_author() {
        let comment = RawConversationComment {
            id: "IC_1".to_string(),
            body: "beep boop".to_string(),
            created_at: "2026-09-28T00:00:00Z".to_string(),
            author: Some(RawCommentAuthor {
                login: "serpiff-bot".to_string(),
                avatar_url: "https://avatars.example/bot".to_string(),
                typename: "Bot".to_string(),
            }),
            viewer_did_author: false,
        };
        let items = assemble_conversation(vec![], vec![comment]);
        match &items[0] {
            ConversationItem::Comment { author, mine, .. } => {
                assert!(author.bot);
                assert!(!mine);
            }
            other => panic!("expected a comment, got {other:?}"),
        }
    }

    #[test]
    fn assemble_conversation_marks_mine_from_viewer_did_author() {
        let comment =
            raw_conversation_comment("IC_1", "hi", "2026-09-28T00:00:00Z", Some("noi"), true);
        let items = assemble_conversation(vec![], vec![comment]);
        match &items[0] {
            ConversationItem::Comment { mine, .. } => assert!(*mine),
            other => panic!("expected a comment, got {other:?}"),
        }
    }

    #[test]
    fn assemble_conversation_marks_a_bot_review_author() {
        let review = RawConversationReview {
            id: "PRR_1".to_string(),
            state: "APPROVED".to_string(),
            body: String::new(),
            submitted_at: Some("2026-09-28T00:00:00Z".to_string()),
            author: Some(RawCommentAuthor {
                login: "serpiff-bot".to_string(),
                avatar_url: "https://avatars.example/bot".to_string(),
                typename: "Bot".to_string(),
            }),
            viewer_did_author: false,
        };
        let items = assemble_conversation(vec![review], vec![]);
        match &items[0] {
            ConversationItem::Review { author, .. } => assert!(author.bot),
            other => panic!("expected a review, got {other:?}"),
        }
    }

    #[test]
    fn assemble_conversation_marks_mine_from_viewer_did_author_for_a_review() {
        let reviews = vec![raw_conversation_review(
            "PRR_1",
            "APPROVED",
            "",
            Some("2026-09-28T00:00:00Z"),
            Some("noi"),
            true,
        )];
        let items = assemble_conversation(reviews, vec![]);
        match &items[0] {
            ConversationItem::Review { mine, .. } => assert!(*mine),
            other => panic!("expected a review, got {other:?}"),
        }
    }

    #[test]
    fn assemble_conversation_sorts_reviews_and_comments_together_by_time() {
        let reviews = vec![raw_conversation_review(
            "PRR_1",
            "APPROVED",
            "",
            Some("2026-09-28T12:00:00Z"),
            Some("alice"),
            false,
        )];
        let comments = vec![
            raw_conversation_comment(
                "IC_late",
                "later",
                "2026-09-28T13:00:00Z",
                Some("noi"),
                true,
            ),
            raw_conversation_comment(
                "IC_early",
                "earlier",
                "2026-09-28T11:00:00Z",
                Some("noi"),
                true,
            ),
        ];
        let items = assemble_conversation(reviews, comments);
        let ids: Vec<&str> = items
            .iter()
            .map(|i| match i {
                ConversationItem::Review { id, .. } => id.as_str(),
                ConversationItem::Comment { id, .. } => id.as_str(),
            })
            .collect();
        assert_eq!(ids, vec!["IC_early", "PRR_1", "IC_late"]);
    }

    #[test]
    fn assemble_conversation_breaks_a_tied_timestamp_by_id() {
        let comments = vec![
            raw_conversation_comment("IC_z", "z", "2026-09-28T12:00:00Z", Some("noi"), true),
            raw_conversation_comment("IC_a", "a", "2026-09-28T12:00:00Z", Some("noi"), true),
        ];
        let items = assemble_conversation(vec![], comments);
        let ids: Vec<&str> = items
            .iter()
            .map(|i| match i {
                ConversationItem::Comment { id, .. } => id.as_str(),
                other => panic!("expected a comment, got {other:?}"),
            })
            .collect();
        assert_eq!(ids, vec!["IC_a", "IC_z"]);
    }

    #[test]
    fn assemble_conversation_breaks_a_tied_timestamp_between_a_review_and_a_comment_by_id() {
        let reviews = vec![raw_conversation_review(
            "PRR_z",
            "APPROVED",
            "",
            Some("2026-09-28T12:00:00Z"),
            Some("alice"),
            false,
        )];
        let comments = vec![raw_conversation_comment(
            "IC_a",
            "hi",
            "2026-09-28T12:00:00Z",
            Some("noi"),
            true,
        )];
        let items = assemble_conversation(reviews, comments);
        let ids: Vec<&str> = items
            .iter()
            .map(|i| match i {
                ConversationItem::Review { id, .. } => id.as_str(),
                ConversationItem::Comment { id, .. } => id.as_str(),
            })
            .collect();
        assert_eq!(ids, vec!["IC_a", "PRR_z"]);
    }

    #[test]
    fn parse_add_issue_comment_response_builds_a_comment() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addComment": {"commentEdge": {"node": {
                "id": "IC_1", "body": "thanks", "createdAt": "2026-09-28T00:00:00Z",
                "author": { "login": "noi", "avatarUrl": "u", "__typename": "User" },
                "viewerDidAuthor": true
            }}}}}"#,
        )
        .expect("parse response");
        let item = parse_add_issue_comment_response(&response).expect("ok");
        match item {
            ConversationItem::Comment { id, body, mine, .. } => {
                assert_eq!(id, "IC_1");
                assert_eq!(body, "thanks");
                assert!(mine);
            }
            other => panic!("expected a comment, got {other:?}"),
        }
    }

    #[test]
    fn parse_add_issue_comment_response_treats_a_null_author_as_ghost() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addComment": {"commentEdge": {"node": {
                "id": "IC_1", "body": "thanks", "createdAt": "2026-09-28T00:00:00Z",
                "author": null, "viewerDidAuthor": true
            }}}}}"#,
        )
        .expect("parse response");
        let item = parse_add_issue_comment_response(&response).expect("ok");
        match item {
            ConversationItem::Comment { author, .. } => {
                assert_eq!(author.login, "ghost");
                assert_eq!(author.avatar_url, "");
            }
            other => panic!("expected a comment, got {other:?}"),
        }
    }

    #[test]
    fn parse_add_issue_comment_response_422s_with_githubs_message_for_a_blank_body() {
        // docs/github-api.md §7: exactly the shape GitHub was observed to
        // return for an empty comment body — `data.addComment: null`
        // alongside `errors[0]`.
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addComment": null},
                "errors": [{"type": "UNPROCESSABLE", "message": "Body cannot be blank"}]}"#,
        )
        .expect("parse response");
        match parse_add_issue_comment_response(&response) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 422);
                assert_eq!(message, "Body cannot be blank");
            }
            other => panic!("expected Github(422), got {other:?}"),
        }
    }

    #[test]
    fn parse_add_issue_comment_response_502s_with_no_node_and_no_errors() {
        let response: GraphqlResponse =
            serde_json::from_str(r#"{"data": {"addComment": null}}"#).expect("parse response");
        match parse_add_issue_comment_response(&response) {
            Err(Error::Github { status, .. }) => assert_eq!(status, 502),
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    #[test]
    fn parse_add_issue_comment_response_trusts_the_comment_node_over_a_stray_error() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"addComment": {"commentEdge": {"node": {
                "id": "IC_1", "body": "thanks", "createdAt": "2026-09-28T00:00:00Z",
                "author": { "login": "noi", "avatarUrl": "u", "__typename": "User" },
                "viewerDidAuthor": true
            }}}}, "errors": [{"path": ["addComment", "commentEdge", "node", "url"], "message": "An internal error occurred, please try again."}]}"#,
        )
        .expect("parse response");
        let item = parse_add_issue_comment_response(&response).expect("posted");
        match item {
            ConversationItem::Comment { id, .. } => assert_eq!(id, "IC_1"),
            other => panic!("expected a comment, got {other:?}"),
        }
    }

    #[test]
    fn conversation_item_serializes_with_a_type_tag() {
        let review = ConversationItem::Review {
            id: "PRR_1".to_string(),
            state: ConversationReviewState::Approved,
            author: ThreadAuthor {
                login: "alice".to_string(),
                avatar_url: "u".to_string(),
                bot: false,
            },
            submitted_at: "2026-09-28T00:00:00Z".to_string(),
            body: String::new(),
            mine: false,
        };
        let value = serde_json::to_value(&review).expect("serialize");
        assert_eq!(value["type"], "review");
        assert_eq!(value["state"], "approved");

        let comment = ConversationItem::Comment {
            id: "IC_1".to_string(),
            author: ThreadAuthor {
                login: "noi".to_string(),
                avatar_url: "u".to_string(),
                bot: false,
            },
            created_at: "2026-09-28T00:00:00Z".to_string(),
            body: "hi".to_string(),
            mine: true,
        };
        let value = serde_json::to_value(&comment).expect("serialize");
        assert_eq!(value["type"], "comment");
    }

    #[test]
    fn merge_conversation_side_appends_and_returns_the_next_cursor_when_there_is_another_page() {
        let mut acc = Vec::new();
        let conn = ConversationConnection {
            page_info: PageInfo {
                has_next_page: true,
                end_cursor: Some("R2".to_string()),
            },
            nodes: vec![raw_conversation_review(
                "PRR_1",
                "APPROVED",
                "",
                Some("2026-09-28T00:00:00Z"),
                Some("alice"),
                false,
            )],
        };
        let next = merge_conversation_side(&mut acc, Some(conn), "reviews").expect("ok");
        assert_eq!(next, Some("R2".to_string()));
        assert_eq!(acc.len(), 1);
    }

    #[test]
    fn merge_conversation_side_returns_none_once_the_last_page_is_reached() {
        let mut acc = Vec::new();
        let conn = ConversationConnection {
            page_info: PageInfo {
                has_next_page: false,
                end_cursor: None,
            },
            nodes: vec![raw_conversation_comment(
                "IC_1",
                "hi",
                "2026-09-28T00:00:00Z",
                Some("noi"),
                true,
            )],
        };
        let next = merge_conversation_side(&mut acc, Some(conn), "comments").expect("ok");
        assert_eq!(next, None);
        assert_eq!(acc.len(), 1);
    }

    #[test]
    fn merge_conversation_side_502s_when_the_requested_side_is_missing() {
        let mut acc: Vec<RawConversationReview> = Vec::new();
        match merge_conversation_side(&mut acc, None, "reviews") {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 502);
                assert!(message.contains("reviews"), "message was: {message:?}");
            }
            other => panic!("expected Github(502), got {other:?}"),
        }
        assert!(acc.is_empty());
    }

    #[test]
    fn parse_conversation_page_parses_a_full_page_with_both_connections() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data":{"repository":{"pullRequest":{
                "body": "the pr body", "createdAt": "2026-09-28T00:00:00Z",
                "author": { "login": "noi", "avatarUrl": "u", "__typename": "User" },
                "reviews": { "pageInfo": { "hasNextPage": true, "endCursor": "R2" },
                    "nodes": [{ "id": "PRR_1", "state": "APPROVED", "body": "",
                        "submittedAt": "2026-09-28T01:00:00Z",
                        "author": { "login": "alice", "avatarUrl": "u", "__typename": "User" },
                        "viewerDidAuthor": false }] },
                "comments": { "pageInfo": { "hasNextPage": false, "endCursor": null },
                    "nodes": [{ "id": "IC_1", "body": "hi", "createdAt": "2026-09-28T02:00:00Z",
                        "author": { "login": "noi", "avatarUrl": "u", "__typename": "User" },
                        "viewerDidAuthor": true }] }
            }}}}"#,
        )
        .expect("parse response");
        let page = parse_conversation_page(&response).expect("parse page");
        assert_eq!(page.body, "the pr body");
        let reviews = page.reviews.expect("reviews present");
        assert!(reviews.page_info.has_next_page);
        assert_eq!(reviews.nodes.len(), 1);
        let comments = page.comments.expect("comments present");
        assert!(!comments.page_info.has_next_page);
        assert_eq!(comments.nodes.len(), 1);
    }

    #[test]
    fn parse_conversation_page_leaves_a_gated_connection_none_when_the_field_is_absent() {
        // What `@include(if: false)` produces on the wire: the field is
        // missing entirely, not `null` — see `ConversationPage`'s own doc on
        // why this needs `Option` + `#[serde(default)]` rather than a plain
        // nullable field.
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data":{"repository":{"pullRequest":{
                "body": "the pr body", "createdAt": "2026-09-28T00:00:00Z",
                "author": { "login": "noi", "avatarUrl": "u", "__typename": "User" },
                "reviews": { "pageInfo": { "hasNextPage": false, "endCursor": null },
                    "nodes": [{ "id": "PRR_2", "state": "COMMENTED", "body": "nit",
                        "submittedAt": "2026-09-28T03:00:00Z",
                        "author": { "login": "alice", "avatarUrl": "u", "__typename": "User" },
                        "viewerDidAuthor": false }] }
            }}}}"#,
        )
        .expect("parse response");
        let page = parse_conversation_page(&response).expect("parse page");
        assert!(page.reviews.is_some());
        assert!(page.comments.is_none());
    }

    #[test]
    fn parse_conversation_page_404s_when_pull_request_is_null() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"repository": {"pullRequest": null}},
                "errors": [{"message": "Could not resolve to a PullRequest"}]}"#,
        )
        .expect("parse response");
        match parse_conversation_page(&response) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 404);
                assert_eq!(message, "Could not resolve to a PullRequest");
            }
            other => panic!("expected Github(404), got {other:?}"),
        }
    }

    #[test]
    fn parse_conversation_page_502s_when_data_is_entirely_null() {
        let response: GraphqlResponse =
            serde_json::from_str(r#"{"data": null, "errors": [{"message": "server error"}]}"#)
                .expect("parse response");
        match parse_conversation_page(&response) {
            Err(Error::Github { status, .. }) => assert_eq!(status, 502),
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    #[test]
    fn parse_pull_request_node_id_response_parses_the_id() {
        let response: GraphqlResponse =
            serde_json::from_str(r#"{"data": {"repository": {"pullRequest": {"id": "PR_x"}}}}"#)
                .expect("parse response");
        let id = parse_pull_request_node_id_response(&response).expect("parse id");
        assert_eq!(id, "PR_x");
    }

    #[test]
    fn parse_pull_request_node_id_response_404s_when_pull_request_is_null() {
        let response: GraphqlResponse = serde_json::from_str(
            r#"{"data": {"repository": {"pullRequest": null}},
                "errors": [{"message": "Could not resolve to a PullRequest"}]}"#,
        )
        .expect("parse response");
        match parse_pull_request_node_id_response(&response) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 404);
                assert_eq!(message, "Could not resolve to a PullRequest");
            }
            other => panic!("expected Github(404), got {other:?}"),
        }
    }

    #[test]
    fn parse_pull_request_node_id_response_502s_when_data_is_entirely_null() {
        let response: GraphqlResponse =
            serde_json::from_str(r#"{"data": null, "errors": [{"message": "server error"}]}"#)
                .expect("parse response");
        match parse_pull_request_node_id_response(&response) {
            Err(Error::Github { status, .. }) => assert_eq!(status, 502),
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    fn gql(json: &str) -> GraphqlResponse {
        serde_json::from_str(json).expect("parse response")
    }

    fn merge_state_json(pr_extra: &str) -> String {
        format!(
            r#"{{"data": {{"repository": {{
                "mergeCommitAllowed": true, "squashMergeAllowed": true, "rebaseMergeAllowed": false,
                "viewerDefaultMergeMethod": "SQUASH", "deleteBranchOnMerge": false,
                "viewerPermission": "ADMIN",
                "pullRequest": {{
                    "id": "PR_1", "state": "OPEN", "isDraft": false, "mergeable": "MERGEABLE",
                    "mergeStateStatus": "CLEAN", "reviewDecision": null,
                    "headRefOid": "{sha}", "headRef": {{"id": "REF_1", "name": "feature"}},
                    "commits": {{"nodes": [{{"commit": {{"statusCheckRollup": {{"state": "SUCCESS"}}}}}}]}},
                    "mergeCommit": null,
                    "viewerCanClose": true, "viewerCanReopen": false, "viewerCanDeleteHeadRef": false,
                    "isMergeQueueEnabled": false,
                    "mergeHeadline": "Merge pull request #1 from o/feature", "mergeBody": "Title",
                    "squashHeadline": "Title (#1)", "squashBody": "* one"
                    {pr_extra}
                }}
            }}}}}}"#,
            sha = "a".repeat(40)
        )
    }

    #[test]
    fn merge_state_query_asks_both_messages_by_alias() {
        assert!(
            MERGE_STATE_QUERY.contains("mergeHeadline: viewerMergeHeadlineText(mergeType: MERGE)")
        );
        assert!(MERGE_STATE_QUERY.contains("squashBody: viewerMergeBodyText(mergeType: SQUASH)"));
    }

    #[test]
    fn parse_merge_state_response_parses_an_open_pull_request() {
        let state = parse_merge_state_response(&gql(&merge_state_json(""))).expect("parse");
        assert_eq!(state.node_id, "PR_1");
        assert_eq!(state.state, PrState::Open);
        assert_eq!(state.mergeable.as_deref(), Some("MERGEABLE"));
        assert_eq!(state.merge_state_status.as_deref(), Some("CLEAN"));
        assert_eq!(state.review_decision, None);
        assert_eq!(state.checks_state.as_deref(), Some("SUCCESS"));
        assert_eq!(state.head_sha.to_string(), "a".repeat(40));
        assert_eq!(
            state.head_ref,
            Some(HeadRef {
                id: "REF_1".into(),
                name: "feature".into()
            })
        );
        assert_eq!(state.merge_commit_sha, None);
        assert_eq!(state.squash_message.title, "Title (#1)");
        assert_eq!(state.merge_message.body, "Title");
        assert_eq!(
            state.methods(),
            vec![MergeMethod::Merge, MergeMethod::Squash]
        );
        assert_eq!(state.default_method(), Some(MergeMethod::Squash));
        assert!(state.can_merge());
        assert!(state.viewer_can_close);
        assert!(!state.viewer_can_delete_head_ref);
    }

    #[test]
    fn parse_merge_state_response_reads_a_merged_pull_request_without_a_head_ref() {
        let json = merge_state_json("")
            .replace(r#""state": "OPEN""#, r#""state": "MERGED""#)
            .replace(
                r#""headRef": {"id": "REF_1", "name": "feature"}"#,
                r#""headRef": null"#,
            )
            .replace(
                r#""mergeCommit": null"#,
                r#""mergeCommit": {"oid": "bbbb"}"#,
            );
        let state = parse_merge_state_response(&gql(&json)).expect("parse");
        assert_eq!(state.state, PrState::Merged);
        assert_eq!(state.head_ref, None);
        assert_eq!(state.merge_commit_sha.as_deref(), Some("bbbb"));
    }

    #[test]
    fn parse_merge_state_response_has_no_checks_state_without_a_rollup() {
        let json = merge_state_json("").replace(
            r#""commits": {"nodes": [{"commit": {"statusCheckRollup": {"state": "SUCCESS"}}}]}"#,
            r#""commits": {"nodes": [{"commit": {"statusCheckRollup": null}}]}"#,
        );
        let state = parse_merge_state_response(&gql(&json)).expect("parse");
        assert_eq!(state.checks_state, None);
    }

    #[test]
    fn parse_merge_state_response_404s_when_pull_request_is_null() {
        let response = gql(r#"{"data": {"repository": {"pullRequest": null}},
                "errors": [{"message": "Could not resolve to a PullRequest"}]}"#);
        match parse_merge_state_response(&response) {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 404);
                assert_eq!(message, "Could not resolve to a PullRequest");
            }
            other => panic!("expected Github(404), got {other:?}"),
        }
    }

    #[test]
    fn parse_merge_state_response_502s_when_data_is_entirely_null() {
        let response = gql(r#"{"data": null, "errors": [{"message": "server error"}]}"#);
        match parse_merge_state_response(&response) {
            Err(Error::Github { status, .. }) => assert_eq!(status, 502),
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    fn pull_request_rule(methods: &str) -> String {
        format!(r#"{{"type": "PULL_REQUEST", "parameters": {{"allowedMergeMethods": {methods}}}}}"#)
    }

    /// The fixture with all three repository methods allowed and `baseRef`
    /// set to `base_ref`.
    fn state_with_base_ref(base_ref: &str) -> MergeState {
        let json = merge_state_json(&format!(r#", "baseRef": {base_ref}"#)).replace(
            r#""rebaseMergeAllowed": false"#,
            r#""rebaseMergeAllowed": true"#,
        );
        parse_merge_state_response(&gql(&json)).expect("parse")
    }

    #[test]
    fn rules_narrow_the_methods_to_squash_only() {
        let rules = pull_request_rule(r#"["SQUASH"]"#);
        let state = state_with_base_ref(&format!(
            r#"{{"rules": {{"nodes": [{rules}]}}, "refUpdateRule": null}}"#
        ));
        assert_eq!(state.methods(), vec![MergeMethod::Squash]);
        assert_eq!(state.default_method(), Some(MergeMethod::Squash));
    }

    #[test]
    fn several_pull_request_rules_intersect() {
        let a = pull_request_rule(r#"["MERGE", "SQUASH"]"#);
        let b = pull_request_rule(r#"["SQUASH", "REBASE"]"#);
        let state = state_with_base_ref(&format!(
            r#"{{"rules": {{"nodes": [{a}, {{"type": "DELETION", "parameters": null}}, {b}]}}, "refUpdateRule": null}}"#
        ));
        assert_eq!(state.methods(), vec![MergeMethod::Squash]);
    }

    #[test]
    fn unknown_method_names_in_a_rule_are_ignored() {
        let rules = pull_request_rule(r#"["REBASE", "FUTURE"]"#);
        let state = state_with_base_ref(&format!(r#"{{"rules": {{"nodes": [{rules}]}}}}"#));
        assert_eq!(state.methods(), vec![MergeMethod::Rebase]);
    }

    #[test]
    fn a_ruleset_requiring_linear_history_removes_merge() {
        let state = state_with_base_ref(
            r#"{"rules": {"nodes": [{"type": "REQUIRED_LINEAR_HISTORY", "parameters": null}]},
                "refUpdateRule": null}"#,
        );
        assert!(state.requires_linear_history);
        assert_eq!(
            state.methods(),
            vec![MergeMethod::Squash, MergeMethod::Rebase]
        );
    }

    #[test]
    fn branch_protection_requiring_linear_history_removes_merge() {
        let state = state_with_base_ref(
            r#"{"rules": {"nodes": []}, "refUpdateRule": {"requiresLinearHistory": true}}"#,
        );
        assert!(state.requires_linear_history);
        assert_eq!(
            state.methods(),
            vec![MergeMethod::Squash, MergeMethod::Rebase]
        );
    }

    #[test]
    fn a_null_base_ref_or_null_rules_narrow_nothing() {
        for base_ref in [
            "null",
            r#"{"rules": null, "refUpdateRule": null}"#,
            r#"{"rules": {"nodes": []}, "refUpdateRule": {"requiresLinearHistory": false}}"#,
        ] {
            let state = state_with_base_ref(base_ref);
            assert_eq!(
                state.methods(),
                vec![MergeMethod::Merge, MergeMethod::Squash, MergeMethod::Rebase],
                "{base_ref}"
            );
        }
        // No baseRef key at all (the default fixture) is the same.
        let state = parse_merge_state_response(&gql(&merge_state_json(""))).unwrap();
        assert!(state.rule_allowed_methods.is_empty());
        assert!(!state.requires_linear_history);
    }

    #[test]
    fn a_rule_allowing_no_method_leaves_none() {
        let rules = pull_request_rule("[]");
        let state = state_with_base_ref(&format!(r#"{{"rules": {{"nodes": [{rules}]}}}}"#));
        assert_eq!(state.methods(), vec![]);
        assert_eq!(state.default_method(), None);
    }

    #[test]
    fn rules_with_nothing_in_common_leave_none() {
        let a = pull_request_rule(r#"["MERGE"]"#);
        let b = pull_request_rule(r#"["SQUASH"]"#);
        let state = state_with_base_ref(&format!(r#"{{"rules": {{"nodes": [{a}, {b}]}}}}"#));
        assert_eq!(state.methods(), vec![]);
        assert_eq!(state.default_method(), None);
    }

    #[test]
    fn a_pull_request_rule_without_a_method_list_is_ignored() {
        let squash = pull_request_rule(r#"["SQUASH"]"#);
        let state = state_with_base_ref(&format!(
            r#"{{"rules": {{"nodes": [
                {{"type": "PULL_REQUEST", "parameters": {{"allowedMergeMethods": null}}}},
                {{"type": "PULL_REQUEST", "parameters": null}},
                {squash}]}}}}"#
        ));
        assert_eq!(state.methods(), vec![MergeMethod::Squash]);
    }

    #[test]
    fn the_default_method_falls_back_when_the_viewers_is_forbidden_by_a_rule() {
        // The fixture's viewerDefaultMergeMethod is SQUASH.
        let rules = pull_request_rule(r#"["MERGE", "REBASE"]"#);
        let state = state_with_base_ref(&format!(r#"{{"rules": {{"nodes": [{rules}]}}}}"#));
        assert_eq!(
            state.methods(),
            vec![MergeMethod::Merge, MergeMethod::Rebase]
        );
        assert_eq!(state.default_method(), Some(MergeMethod::Merge));
    }

    #[test]
    fn default_merge_method_prefers_the_viewers_when_allowed() {
        use MergeMethod::*;
        assert_eq!(
            default_merge_method(&[Merge, Squash, Rebase], Some(Rebase)),
            Some(Rebase)
        );
        assert_eq!(
            default_merge_method(&[Merge, Squash], Some(Squash)),
            Some(Squash)
        );
    }

    #[test]
    fn default_merge_method_falls_back_in_merge_squash_rebase_order() {
        use MergeMethod::*;
        assert_eq!(
            default_merge_method(&[Squash, Rebase], Some(Merge)),
            Some(Squash)
        );
        assert_eq!(default_merge_method(&[Rebase, Squash], None), Some(Squash));
        assert_eq!(default_merge_method(&[Rebase], None), Some(Rebase));
        assert_eq!(default_merge_method(&[Merge, Rebase], None), Some(Merge));
        assert_eq!(default_merge_method(&[], Some(Merge)), None);
    }

    #[test]
    fn can_merge_needs_write_or_better() {
        let mut state = parse_merge_state_response(&gql(&merge_state_json(""))).unwrap();
        for (permission, expected) in [
            ("ADMIN", true),
            ("MAINTAIN", true),
            ("WRITE", true),
            ("TRIAGE", false),
            ("READ", false),
        ] {
            state.viewer_permission = Some(permission.to_string());
            assert_eq!(state.can_merge(), expected, "{permission}");
        }
        state.viewer_permission = None;
        assert!(!state.can_merge());
    }

    #[test]
    fn pr_state_from_rest_lets_merged_win_over_closed() {
        assert_eq!(PrState::from_rest("open", false), PrState::Open);
        assert_eq!(PrState::from_rest("closed", false), PrState::Closed);
        assert_eq!(PrState::from_rest("closed", true), PrState::Merged);
    }

    #[test]
    fn pr_state_text_round_trips() {
        for s in [PrState::Open, PrState::Closed, PrState::Merged] {
            assert_eq!(PrState::parse(s.as_str()).unwrap(), s);
        }
        assert!(PrState::parse("draft").is_err());
    }

    #[test]
    fn merge_state_query_asks_the_stack() {
        assert!(MERGE_STATE_QUERY.contains("stackEntry { position }"));
        assert!(MERGE_STATE_QUERY.contains("entries(first:50)"));
    }

    #[test]
    fn a_pull_request_outside_a_stack_has_no_stack() {
        let state = parse_merge_state_response(&gql(&merge_state_json(
            r#", "stack": null, "stackEntry": null"#,
        )))
        .unwrap();
        assert_eq!(state.stack, None);
        let state = parse_merge_state_response(&gql(&merge_state_json(""))).unwrap();
        assert_eq!(state.stack, None);
    }

    fn entry(position: u32, number: u64, state: &str, draft: bool) -> String {
        format!(
            r#"{{"position": {position}, "pullRequest": {{"number": {number}, "title": "t{number}",
                "state": "{state}", "isDraft": {draft}, "headRefOid": "{n}"}}}}"#,
            n = number.to_string().repeat(3)
        )
    }

    #[test]
    fn the_stack_lists_the_open_pull_requests_below_nearest_first() {
        let extra = format!(
            r#", "stackEntry": {{"position": 4}},
            "stack": {{"number": 9, "size": 5, "entries": {{"nodes": [{}, {}, {}, {}, {}]}}}}"#,
            entry(1, 140, "MERGED", false),
            entry(2, 141, "OPEN", false),
            entry(3, 142, "OPEN", true),
            entry(4, 143, "OPEN", false),
            entry(5, 144, "OPEN", false),
        );
        let state = parse_merge_state_response(&gql(&merge_state_json(&extra))).unwrap();
        assert_eq!(
            state.stack,
            Some(StackInfo {
                number: 9,
                position: 4,
                size: 5,
                below: vec![
                    StackBelow {
                        number: 142,
                        title: "t142".into(),
                        is_draft: true,
                        head_sha: "142142142".into(),
                    },
                    StackBelow {
                        number: 141,
                        title: "t141".into(),
                        is_draft: false,
                        head_sha: "141141141".into(),
                    },
                ],
            })
        );
    }

    #[test]
    fn the_bottom_of_a_stack_has_nothing_below() {
        let extra = format!(
            r#", "stackEntry": {{"position": 1}},
            "stack": {{"number": 9, "size": 2, "entries": {{"nodes": [{}, {}]}}}}"#,
            entry(1, 140, "OPEN", false),
            entry(2, 141, "OPEN", false),
        );
        let state = parse_merge_state_response(&gql(&merge_state_json(&extra))).unwrap();
        let stack = state.stack.unwrap();
        assert_eq!((stack.position, stack.size), (1, 2));
        assert!(stack.below.is_empty());
    }

    #[test]
    fn merge_async_body_always_carries_the_head_and_direct_merge() {
        let sha: Sha = "c".repeat(40).parse().unwrap();
        let body = build_merge_async_body(MergeMethod::Squash, &sha, Some("T"), Some("B"));
        assert_eq!(body["merge_method"], "squash");
        assert_eq!(body["merge_action"], "direct_merge");
        assert_eq!(body["sha"], "c".repeat(40));
        assert_eq!(body["commit_title"], "T");
        assert_eq!(body["commit_message"], "B");
    }

    #[test]
    fn merge_async_body_for_rebase_sends_no_message() {
        let sha: Sha = "c".repeat(40).parse().unwrap();
        let body = build_merge_async_body(MergeMethod::Rebase, &sha, Some("T"), Some("B"));
        assert_eq!(body["merge_method"], "rebase");
        assert!(body.get("commit_title").is_none());
        assert!(body.get("commit_message").is_none());
    }

    #[test]
    fn merge_async_body_keeps_a_cleared_message_and_leaves_out_a_missing_one() {
        let sha: Sha = "c".repeat(40).parse().unwrap();
        let cleared = build_merge_async_body(MergeMethod::Merge, &sha, Some("T"), Some(""));
        assert_eq!(cleared["commit_message"], "");
        let missing = build_merge_async_body(MergeMethod::Merge, &sha, Some("T"), None);
        assert!(missing.get("commit_message").is_none());
    }

    #[test]
    fn merge_async_answers_are_read_by_their_status_field() {
        let pending = r#"{"status":"pending","details":{"message":"x","uuid":"u1"}}"#;
        let merged = r#"{"status":"merged","details":{"message":"x","sha":"abc"}}"#;
        let failed =
            r#"{"status":"failed","details":{"message":"Pull request head branch was modified."}}"#;
        assert_eq!(
            interpret_merge_async(202, pending).unwrap(),
            (
                MergeAsyncStatus::Pending {
                    uuid: Some("u1".into())
                },
                false
            )
        );
        assert_eq!(
            interpret_merge_async(200, merged).unwrap(),
            (
                MergeAsyncStatus::Merged {
                    sha: Some("abc".into())
                },
                false
            )
        );
        // 400 and 409 carry the same shape and are not thrown as HTTP errors.
        assert_eq!(
            interpret_merge_async(400, failed).unwrap(),
            (
                MergeAsyncStatus::Failed {
                    message: "Pull request head branch was modified.".into()
                },
                false
            )
        );
        assert_eq!(
            interpret_merge_async(409, pending).unwrap(),
            (
                MergeAsyncStatus::Pending {
                    uuid: Some("u1".into())
                },
                true
            )
        );
    }

    #[test]
    fn a_failed_without_a_message_gets_a_generic_one() {
        for body in [
            r#"{"status":"failed","details":{"message":"  "}}"#,
            r#"{"status":"failed"}"#,
        ] {
            let (parsed, _) = interpret_merge_async(400, body).unwrap();
            assert_eq!(
                done_outcome(parsed),
                MergeAsyncOutcome::Failed {
                    message: "GitHub could not merge this pull request.".into()
                }
            );
        }
    }

    #[test]
    fn merge_async_other_http_errors_are_github_errors() {
        for status in [403, 404, 422] {
            match interpret_merge_async(status, r#"{"message":"Not Found"}"#) {
                Err(Error::Github { status: s, message }) => {
                    assert_eq!(s, status);
                    assert_eq!(message, "Not Found");
                }
                other => panic!("expected Github({status}), got {other:?}"),
            }
        }
        // A 400 that is not the status shape stays an error too.
        assert!(matches!(
            interpret_merge_async(400, r#"{"message":"Problems parsing JSON"}"#),
            Err(Error::Github { status: 400, .. })
        ));
        // A success without a known status is malformed.
        assert!(matches!(
            interpret_merge_async(200, "{}"),
            Err(Error::Github { status: 502, .. })
        ));
    }

    #[test]
    fn parse_merge_mutation_response_accepts_the_pull_request_node() {
        let response = gql(
            r#"{"data": {"closePullRequest": {"pullRequest": {"id": "PR_1", "state": "MERGED"}}}}"#,
        );
        parse_merge_mutation_response(&response, "closePullRequest").expect("ok");
    }

    #[test]
    fn parse_merge_mutation_response_maps_unprocessable_to_422_verbatim() {
        let response = gql(r#"{"data": {"closePullRequest": null},
                "errors": [{"type": "UNPROCESSABLE", "path": ["closePullRequest"],
                            "message": "Head branch was modified. Review and try the merge again."}]}"#);
        match parse_merge_mutation_response(&response, "closePullRequest") {
            Err(Error::Github { status, message }) => {
                assert_eq!(status, 422);
                assert_eq!(
                    message,
                    "Head branch was modified. Review and try the merge again."
                );
            }
            other => panic!("expected Github(422), got {other:?}"),
        }
    }

    #[test]
    fn parse_merge_mutation_response_treats_delete_ref_with_a_null_mutation_id_as_success() {
        let response = gql(r#"{"data": {"deleteRef": {"clientMutationId": null}}}"#);
        parse_merge_mutation_response(&response, "deleteRef").expect("ok");
    }

    #[test]
    fn parse_merge_mutation_response_maps_a_missing_ref_to_422() {
        let response = gql(r#"{"data": {"deleteRef": null},
                "errors": [{"type": "NOT_FOUND",
                            "message": "Could not resolve to a node with the global id of 'REF_1'"}]}"#);
        match parse_merge_mutation_response(&response, "deleteRef") {
            Err(Error::Github { status: 422, .. }) => {}
            other => panic!("expected Github(422), got {other:?}"),
        }
    }

    #[test]
    fn parse_merge_mutation_response_reads_the_nodes_state_and_merge_commit() {
        let response = gql(r#"{"data": {"closePullRequest": {"pullRequest":
                {"id": "PR_1", "state": "MERGED", "mergeCommit": {"oid": "abc"}}}}}"#);
        let outcome = parse_merge_mutation_response(&response, "closePullRequest").unwrap();
        assert_eq!(outcome.state, Some(PrState::Merged));
        assert_eq!(outcome.merge_commit_sha.as_deref(), Some("abc"));
        let response = gql(r#"{"data": {"deleteRef": {"clientMutationId": null}}}"#);
        assert_eq!(
            parse_merge_mutation_response(&response, "deleteRef").unwrap(),
            MutationOutcome::default()
        );
    }

    #[test]
    fn parse_merge_mutation_response_trusts_the_node_over_a_stray_error() {
        let response = gql(
            r#"{"data": {"closePullRequest": {"pullRequest": {"id": "PR_1", "state": "CLOSED"}}},
                "errors": [{"message": "An internal error occurred"}]}"#,
        );
        parse_merge_mutation_response(&response, "closePullRequest").expect("ok");
    }

    #[test]
    fn parse_merge_mutation_response_502s_with_neither_node_nor_error() {
        let response = gql(r#"{"data": {}}"#);
        match parse_merge_mutation_response(&response, "reopenPullRequest") {
            Err(Error::Github { status: 502, .. }) => {}
            other => panic!("expected Github(502), got {other:?}"),
        }
    }

    #[test]
    fn a_rest_pull_request_reads_merged_apart_from_closed() {
        let parse = |state: &str, merged: &str| {
            let json = format!(
                r#"{{"number": 1, "title": "t", "state": "{state}", {merged}
                    "head": {{"sha": "{sha}", "ref": "h"}}, "base": {{"sha": "{sha}", "ref": "main"}}}}"#,
                sha = "a".repeat(40)
            );
            let r: PullRequestResponse = serde_json::from_str(&json).expect("parse");
            PullRequest::try_from(r).expect("convert").pr_state()
        };
        assert_eq!(parse("open", r#""merged": false,"#), PrState::Open);
        assert_eq!(parse("closed", r#""merged": false,"#), PrState::Closed);
        assert_eq!(parse("closed", r#""merged": true,"#), PrState::Merged);
        // `merged` absent (an older payload) reads as not merged.
        assert_eq!(parse("closed", ""), PrState::Closed);
    }

    // -- Conditional requests and the rate-limit record (docs/design.md §100)

    type ScriptedResponse = (u16, Vec<(&'static str, String)>, Vec<u8>);

    /// Accepts one connection per scripted response, in order, answering each
    /// with the next response (`Connection: close`). Returns the base URL and
    /// the request heads (lower-cased) it saw. Every test's server has its own
    /// port, so the static ETag cache never mixes URLs between tests.
    async fn spawn_scripted_http_server(
        responses: Vec<ScriptedResponse>,
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock server");
        let addr = listener.local_addr().expect("local_addr");
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen_task = seen.clone();
        tokio::spawn(async move {
            for (status, headers, body) in responses {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                while find_subslice(&buf, b"\r\n\r\n").is_none() {
                    match stream.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                seen_task
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&buf).to_ascii_lowercase());
                let mut head = format!(
                    "HTTP/1.1 {status} status\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (k, v) in headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&body).await;
                let _ = stream.shutdown().await;
            }
        });
        // A path tag per server makes the base URL (the key of both the ETag
        // cache and the rate-limit record) unique even if a port is reused.
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let tag = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        (format!("http://{addr}/t{tag}"), seen)
    }

    fn etag_hdr(v: &str) -> Vec<(&'static str, String)> {
        vec![("ETag", v.to_string())]
    }

    fn pr_body(number: u64, title: &str) -> Vec<u8> {
        format!(
            r#"{{"number": {number}, "title": "{title}", "state": "open",
                "head": {{"sha": "{sha}", "ref": "h"}}, "base": {{"sha": "{sha}", "ref": "main"}}}}"#,
            sha = "a".repeat(40)
        )
        .into_bytes()
    }

    fn has_if_none_match(req: &str, etag: &str) -> bool {
        req.contains(&format!("if-none-match: {}", etag.to_ascii_lowercase()))
    }

    #[tokio::test]
    async fn get_pull_request_reuses_the_remembered_body_on_304() {
        let (base, seen) = spawn_scripted_http_server(vec![
            (200, etag_hdr("\"v1\""), pr_body(7, "first")),
            (304, etag_hdr("\"v1\""), Vec::new()),
        ])
        .await;
        let a = get_pull_request_at(&base, "tok", "o", "r", 7)
            .await
            .unwrap();
        let b = get_pull_request_at(&base, "tok", "o", "r", 7)
            .await
            .unwrap();
        assert_eq!(a.title, "first");
        assert_eq!(b.title, "first");
        let seen = seen.lock().unwrap();
        assert!(!seen[0].contains("if-none-match"), "{}", seen[0]);
        assert!(has_if_none_match(&seen[1], "\"v1\""), "{}", seen[1]);
    }

    #[tokio::test]
    async fn a_changed_etag_replaces_the_remembered_body() {
        let (base, seen) = spawn_scripted_http_server(vec![
            (200, etag_hdr("\"v1\""), pr_body(7, "first")),
            (200, etag_hdr("\"v2\""), pr_body(7, "second")),
            (304, etag_hdr("\"v2\""), Vec::new()),
        ])
        .await;
        for expected in ["first", "second", "second"] {
            let pr = get_pull_request_at(&base, "tok", "o", "r", 7)
                .await
                .unwrap();
            assert_eq!(pr.title, expected);
        }
        let seen = seen.lock().unwrap();
        assert!(has_if_none_match(&seen[1], "\"v1\""));
        assert!(has_if_none_match(&seen[2], "\"v2\""));
    }

    #[tokio::test]
    async fn a_response_without_an_etag_is_not_sent_conditionally_next_time() {
        let (base, seen) = spawn_scripted_http_server(vec![
            (200, etag_hdr("\"v1\""), pr_body(7, "first")),
            // No ETag: the old entry must go, not linger.
            (200, Vec::new(), pr_body(7, "second")),
            (200, Vec::new(), pr_body(7, "third")),
        ])
        .await;
        for expected in ["first", "second", "third"] {
            let pr = get_pull_request_at(&base, "tok", "o", "r", 7)
                .await
                .unwrap();
            assert_eq!(pr.title, expected);
        }
        let seen = seen.lock().unwrap();
        assert!(has_if_none_match(&seen[1], "\"v1\""));
        assert!(!seen[2].contains("if-none-match"), "{}", seen[2]);
    }

    #[tokio::test]
    async fn get_branch_tip_reuses_the_remembered_body_on_304() {
        let sha = "b".repeat(40);
        let body = format!(r#"{{"object":{{"sha":"{sha}"}}}}"#).into_bytes();
        let (base, seen) = spawn_scripted_http_server(vec![
            (200, etag_hdr("W/\"t1\""), body),
            (304, etag_hdr("W/\"t1\""), Vec::new()),
        ])
        .await;
        let a = get_branch_tip_at(&base, "tok", "o", "r", "main")
            .await
            .unwrap();
        let b = get_branch_tip_at(&base, "tok", "o", "r", "main")
            .await
            .unwrap();
        assert_eq!(a, Some(sha.parse().unwrap()));
        assert_eq!(b, a);
        assert!(has_if_none_match(&seen.lock().unwrap()[1], "W/\"t1\""));
    }

    #[tokio::test]
    async fn a_missing_branch_is_not_remembered() {
        let (base, seen) = spawn_scripted_http_server(vec![
            (
                404,
                etag_hdr("\"x\""),
                br#"{"message":"Not Found"}"#.to_vec(),
            ),
            (404, Vec::new(), br#"{"message":"Not Found"}"#.to_vec()),
        ])
        .await;
        for _ in 0..2 {
            assert_eq!(
                get_branch_tip_at(&base, "tok", "o", "r", "gone")
                    .await
                    .unwrap(),
                None
            );
        }
        assert!(!seen.lock().unwrap()[1].contains("if-none-match"));
    }

    #[tokio::test]
    async fn find_pull_requests_for_branch_reuses_the_remembered_body_on_304() {
        let list = format!("[{}]", String::from_utf8(pr_body(3, "listed")).unwrap()).into_bytes();
        let (base, seen) = spawn_scripted_http_server(vec![
            (200, etag_hdr("\"l1\""), list),
            (304, etag_hdr("\"l1\""), Vec::new()),
        ])
        .await;
        let a = find_pull_requests_for_branch_at(&base, "tok", "o", "r", "h")
            .await
            .unwrap();
        let b = find_pull_requests_for_branch_at(&base, "tok", "o", "r", "h")
            .await
            .unwrap();
        assert_eq!(a.open.as_ref().map(|p| p.number), Some(3));
        assert_eq!(b.open.as_ref().map(|p| p.number), Some(3));
        assert!(has_if_none_match(&seen.lock().unwrap()[1], "\"l1\""));
    }

    fn rate_headers(remaining: u64, reset: i64) -> Vec<(&'static str, String)> {
        vec![
            ("X-RateLimit-Remaining", remaining.to_string()),
            ("X-RateLimit-Reset", reset.to_string()),
        ]
    }

    #[tokio::test]
    async fn rest_responses_record_the_rate_limit_per_base_url_even_on_304() {
        let mut h200 = etag_hdr("\"v\"");
        h200.extend(rate_headers(4000, 5_000_000_000));
        let (base, _) = spawn_scripted_http_server(vec![
            (200, h200, pr_body(1, "t")),
            (304, rate_headers(3999, 5_000_000_000), Vec::new()),
        ])
        .await;
        assert_eq!(rest_rate_limit(&base), None);
        get_pull_request_at(&base, "tok", "o", "r", 1)
            .await
            .unwrap();
        assert_eq!(rest_rate_limit(&base).unwrap().remaining, 4000);
        get_pull_request_at(&base, "tok", "o", "r", 1)
            .await
            .unwrap();
        assert_eq!(
            rest_rate_limit(&base),
            Some(RestRateLimit {
                remaining: 3999,
                reset: 5_000_000_000
            })
        );
        // The default base is untouched by a test server's responses.
        assert!(rest_rate_limit("http://127.0.0.1:1").is_none());
    }

    fn now_secs() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64
    }

    #[tokio::test]
    async fn a_403_rate_limit_and_a_429_pause_rest() {
        let (base, _) = spawn_scripted_http_server(vec![(
            403,
            vec![
                ("X-RateLimit-Remaining", "0".to_string()),
                ("X-RateLimit-Reset", "5000000000".to_string()),
            ],
            br#"{"message":"API rate limit exceeded for user"}"#.to_vec(),
        )])
        .await;
        let err = get_pull_request_at(&base, "tok", "o", "r", 1)
            .await
            .expect_err("403");
        assert!(matches!(err, Error::Github { status: 403, .. }));
        assert_eq!(rest_paused_until(&base, 1_000), Some(5_000_000_000));

        let (base, _) = spawn_scripted_http_server(vec![(
            429,
            vec![("Retry-After", "120".to_string())],
            b"slow down".to_vec(),
        )])
        .await;
        let before = now_secs();
        get_branch_tip_at(&base, "tok", "o", "r", "m")
            .await
            .expect_err("429");
        let after = now_secs();
        let until = rest_paused_until(&base, before).expect("paused");
        assert!((before + 120..=after + 120).contains(&until), "{until}");
    }

    #[tokio::test]
    async fn a_secondary_limit_403_pauses_for_retry_after_not_the_primary_reset() {
        let (base, _) = spawn_scripted_http_server(vec![(
            403,
            vec![
                ("X-RateLimit-Remaining", "4000".to_string()),
                ("X-RateLimit-Reset", "5000000000".to_string()),
                ("Retry-After", "30".to_string()),
            ],
            br#"{"message":"You have exceeded a secondary rate limit"}"#.to_vec(),
        )])
        .await;
        let before = now_secs();
        get_pull_request_at(&base, "tok", "o", "r", 1)
            .await
            .expect_err("403");
        let after = now_secs();
        let until = rest_paused_until(&base, before).expect("paused");
        assert!((before + 30..=after + 30).contains(&until), "{until}");
    }

    #[tokio::test]
    async fn a_304_without_a_remembered_body_is_an_error() {
        let (base, _) = spawn_scripted_http_server(vec![(304, Vec::new(), Vec::new())]).await;
        let err = get_pull_request_at(&base, "tok", "o", "r", 1)
            .await
            .expect_err("304");
        assert!(matches!(err, Error::Github { status: 304, .. }), "{err:?}");
    }

    #[tokio::test]
    async fn an_error_response_with_an_etag_is_not_remembered() {
        let (base, seen) = spawn_scripted_http_server(vec![
            (500, etag_hdr("\"e\""), br#"{"message":"boom"}"#.to_vec()),
            (200, Vec::new(), pr_body(1, "ok")),
        ])
        .await;
        get_pull_request_at(&base, "tok", "o", "r", 1)
            .await
            .expect_err("500");
        get_pull_request_at(&base, "tok", "o", "r", 1)
            .await
            .unwrap();
        assert!(!seen.lock().unwrap()[1].contains("if-none-match"));
    }

    #[tokio::test]
    async fn an_unparsable_body_is_a_502() {
        let (base, _) =
            spawn_scripted_http_server(vec![(200, Vec::new(), b"not json".to_vec())]).await;
        let err = get_pull_request_at(&base, "tok", "o", "r", 1)
            .await
            .expect_err("parse");
        assert!(matches!(err, Error::Github { status: 502, .. }), "{err:?}");
    }

    #[tokio::test]
    async fn merge_and_remove_review_requests_record_the_rate_limit() {
        let limited = || {
            (
                429,
                vec![("Retry-After", "100".to_string())],
                b"{}".to_vec(),
            )
        };
        let (base, _) = spawn_scripted_http_server(vec![limited()]).await;
        let sha: Sha = "a".repeat(40).parse().unwrap();
        let _ = merge_pull_request_async_at(
            &base,
            "tok",
            "o",
            "r",
            1,
            MergeMethod::Squash,
            &sha,
            None,
            None,
            MergeWait::default(),
        )
        .await;
        assert!(rest_paused_until(&base, now_secs()).is_some());

        let (base, _) = spawn_scripted_http_server(vec![limited()]).await;
        let _ = remove_review_requests_at(&base, "tok", "o", "r", 1, &["u".to_string()], &[]).await;
        assert!(rest_paused_until(&base, now_secs()).is_some());

        // A success records its headers too.
        let (base, _) = spawn_scripted_http_server(vec![(
            200,
            rate_headers(10, 5_000_000_000),
            b"{}".to_vec(),
        )])
        .await;
        remove_review_requests_at(&base, "tok", "o", "r", 1, &["u".to_string()], &[])
            .await
            .unwrap();
        assert_eq!(rest_rate_limit(&base).unwrap().remaining, 10);
    }

    #[tokio::test]
    async fn a_graphql_resource_response_is_not_recorded() {
        let mut h = rate_headers(1, 5_000_000_000);
        h.push(("X-RateLimit-Resource", "graphql".to_string()));
        let (base, _) = spawn_scripted_http_server(vec![(200, h, pr_body(1, "t"))]).await;
        get_pull_request_at(&base, "tok", "o", "r", 1)
            .await
            .unwrap();
        assert_eq!(rest_rate_limit(&base), None);
    }
}
