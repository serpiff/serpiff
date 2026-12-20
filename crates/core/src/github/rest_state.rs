//! Conditional REST requests and the REST rate-limit record
//! (docs/design.md §100, docs/github-api.md §26).
//!
//! * A process-wide ETag cache (URL -> ETag + raw body) lets the polled GET
//!   endpoints send `If-None-Match`; a 304 does not count against the 5000/h
//!   REST limit and the remembered body is used instead.
//! * Every REST response's `X-RateLimit-Remaining` / `X-RateLimit-Reset` is
//!   remembered per API base URL, so a caller (the server's poller) can pause
//!   its own REST calls when the allowance runs low. Nothing in `core` pauses
//!   by itself: user-initiated calls always go through.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use reqwest::header::{HeaderMap, HeaderValue};

use super::{bounded_error_message, http_client};
use crate::error::Result;

/// How many URLs the ETag cache remembers before it drops the one unused for
/// the longest. The limit counts URLs, not bytes: the URLs are the polled
/// `pulls/{n}`, `git/ref/heads/{base}` and `pulls?head=` ones, so about as
/// many as there are sessions (tens), far below the limit, and each body is a
/// single PR (a few KiB) or a short list.
pub(crate) const ETAG_CACHE_CAPACITY: usize = 2000;

/// REST pauses (see [`rest_paused_until`]) while fewer calls than this remain.
pub const REST_PAUSE_BELOW: u64 = 500;

/// How long a rate-limited response without any reset information is
/// treated as limiting us.
const DEFAULT_RESET_AFTER_SECS: i64 = 60;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

// ---------------------------------------------------------------- ETag cache

struct Entry {
    etag: String,
    body: Bytes,
    last_used: u64,
}

/// URL -> (ETag, body), bounded; the least recently used entry goes first.
pub(crate) struct EtagCache {
    capacity: usize,
    tick: u64,
    map: HashMap<String, Entry>,
}

impl EtagCache {
    pub(crate) fn new(capacity: usize) -> Self {
        Self {
            capacity,
            tick: 0,
            map: HashMap::new(),
        }
    }

    /// The remembered ETag and body of `url`; counts as a use.
    pub(crate) fn get(&mut self, url: &str) -> Option<(String, Bytes)> {
        self.tick += 1;
        let tick = self.tick;
        let e = self.map.get_mut(url)?;
        e.last_used = tick;
        Some((e.etag.clone(), e.body.clone()))
    }

    pub(crate) fn put(&mut self, url: &str, etag: String, body: Bytes) {
        self.tick += 1;
        self.map.insert(
            url.to_string(),
            Entry {
                etag,
                body,
                last_used: self.tick,
            },
        );
        while self.map.len() > self.capacity {
            let Some(oldest) = self
                .map
                .iter()
                .min_by_key(|(_, e)| e.last_used)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            self.map.remove(&oldest);
        }
    }

    pub(crate) fn remove(&mut self, url: &str) {
        self.map.remove(url);
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.map.len()
    }

    #[cfg(test)]
    pub(crate) fn contains(&self, url: &str) -> bool {
        self.map.contains_key(url)
    }
}

fn etag_cache() -> &'static Mutex<EtagCache> {
    static CACHE: OnceLock<Mutex<EtagCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(EtagCache::new(ETAG_CACHE_CAPACITY)))
}

/// GETs `url` with the headers every serpiff REST read sends, adding
/// `If-None-Match` when an ETag for the URL is remembered. Returns the status
/// and the raw body: a 304 comes back as `200` with the remembered body. A 200
/// remembers its ETag (and forgets the URL's entry when it has none); other
/// statuses are returned as they are and remembered nowhere. Rate-limit
/// headers are recorded for `base_url`.
pub(crate) async fn conditional_get(
    base_url: &str,
    url: &str,
    token: &str,
) -> Result<(u16, Bytes)> {
    // Copy the remembered body now, so an eviction while we wait for the
    // response cannot leave a 304 without its body.
    let cached = lock(etag_cache()).get(url);
    let mut request = http_client()
        .get(url)
        .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header(reqwest::header::USER_AGENT, "serpiff");
    if let Some((etag, _)) = &cached {
        request = request.header(reqwest::header::IF_NONE_MATCH, etag.as_str());
    }
    let response = request.send().await?;
    let status = response.status();
    record_rate_limit(base_url, response.headers());

    if status == reqwest::StatusCode::NOT_MODIFIED
        && let Some((_, body)) = cached
    {
        return Ok((200, body));
    }

    let etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let headers = response.headers().clone();
    // A failed read of an error body still reports the status (as the
    // `.text().await.unwrap_or_default()` before #1507 did), so a 404 stays a
    // 404; a success body must be read in full.
    let body = if status.is_success() {
        response.bytes().await?
    } else {
        response.bytes().await.unwrap_or_default()
    };
    if status.is_success() {
        let mut cache = lock(etag_cache());
        match etag {
            Some(etag) => cache.put(url, etag, body.clone()),
            None => cache.remove(url),
        }
    } else {
        let message = String::from_utf8_lossy(&body);
        record_rate_limited(base_url, status.as_u16(), &headers, &message);
    }
    Ok((status.as_u16(), body))
}

/// The `Error::Github` message for a non-success response body.
pub(crate) fn error_message(body: &[u8]) -> String {
    bounded_error_message(String::from_utf8_lossy(body).into_owned())
}

// ---------------------------------------------------------------- rate limit

/// The REST (core) allowance as of the last response seen for one API base.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RestRateLimit {
    /// Calls left in the current window.
    pub remaining: u64,
    /// When the window resets (unix seconds).
    pub reset: i64,
}

/// What is remembered for one API base: the allowance of the current window
/// (as of the responses seen) and, separately, how long a refusal (429, or a
/// rate-limit 403) asked us to wait. A later ordinary response must not erase
/// the second.
#[derive(Default)]
struct BaseState {
    window: Option<RestRateLimit>,
    refused_until: Option<i64>,
}

fn limits() -> &'static Mutex<HashMap<String, BaseState>> {
    static LIMITS: OnceLock<Mutex<HashMap<String, BaseState>>> = OnceLock::new();
    LIMITS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get(name)
        .and_then(|v: &HeaderValue| v.to_str().ok())
}

/// Whether the response counts against the REST core allowance: a
/// `X-RateLimit-Resource` other than `core` (graphql, search, …) does not.
fn is_core(headers: &HeaderMap) -> bool {
    header_str(headers, "x-ratelimit-resource").is_none_or(|r| r.trim() == "core")
}

/// Remembers the `X-RateLimit-Remaining` / `-Reset` of a response from
/// `base_url` (a 304 carries them too).
pub(crate) fn record_rate_limit(base_url: &str, headers: &HeaderMap) {
    if !is_core(headers) {
        return;
    }
    let remaining =
        header_str(headers, "x-ratelimit-remaining").and_then(|v| v.trim().parse().ok());
    let reset = header_str(headers, "x-ratelimit-reset").and_then(|v| v.trim().parse().ok());
    if let (Some(remaining), Some(reset)) = (remaining, reset) {
        let mut all = lock(limits());
        let state = all.entry(base_url.to_string()).or_default();
        // Responses of concurrent requests can arrive out of order: within
        // one window keep the smaller remaining; a newer window replaces;
        // a response of an earlier window (smaller reset) is dropped.
        let remaining = match state.window {
            Some(w) if reset < w.reset => return,
            Some(w) if w.reset == reset => w.remaining.min(remaining),
            _ => remaining,
        };
        state.window = Some(RestRateLimit { remaining, reset });
    }
}

/// A rate-limit refusal (429, or a 403 whose body says "rate limit") pauses
/// REST until, in GitHub's order: `Retry-After` seconds from now; else the
/// `X-RateLimit-Reset` when `X-RateLimit-Remaining` is 0 (a secondary limit's
/// 403 carries the primary window's non-zero remaining and a far reset, which
/// say nothing about it); else 60 seconds from now.
pub(crate) fn record_rate_limited(base_url: &str, status: u16, headers: &HeaderMap, message: &str) {
    record_rate_limited_at(base_url, status, headers, message, now_unix());
}

fn record_rate_limited_at(
    base_url: &str,
    status: u16,
    headers: &HeaderMap,
    message: &str,
    now: i64,
) {
    let limited =
        status == 429 || (status == 403 && message.to_ascii_lowercase().contains("rate limit"));
    if !limited || !is_core(headers) {
        return;
    }
    let parse = |name| header_str(headers, name).and_then(|v| v.trim().parse::<i64>().ok());
    let until = parse("retry-after")
        .map(|s| now + s)
        .or_else(|| {
            (parse("x-ratelimit-remaining") == Some(0))
                .then(|| parse("x-ratelimit-reset"))
                .flatten()
        })
        .unwrap_or(now + DEFAULT_RESET_AFTER_SECS);
    let mut all = lock(limits());
    let state = all.entry(base_url.to_string()).or_default();
    state.refused_until = Some(state.refused_until.map_or(until, |u| u.max(until)));
}

/// The allowance of the current window last seen for `base_url`
/// (`DEFAULT_API_BASE` for the real GitHub), if any response carried it.
pub fn rest_rate_limit(base_url: &str) -> Option<RestRateLimit> {
    lock(limits()).get(base_url)?.window
}

/// When a poller should resume REST calls against `base_url`: the later of
/// the window's reset (when fewer than [`REST_PAUSE_BELOW`] calls remain) and
/// the end of a refusal's wait, whichever still lies ahead of `now_unix`;
/// `None` when neither does.
pub fn rest_paused_until(base_url: &str, now_unix: i64) -> Option<i64> {
    let all = lock(limits());
    let state = all.get(base_url)?;
    let low = state
        .window
        .filter(|w| w.remaining < REST_PAUSE_BELOW && now_unix < w.reset)
        .map(|w| w.reset);
    let refused = state.refused_until.filter(|&u| now_unix < u);
    low.max(refused)
}

/// Records the headers and, for a failure, the rate-limit refusal of a REST
/// response whose body the caller reads itself.
pub(crate) fn note_response(base_url: &str, status: u16, headers: &HeaderMap, body: &str) {
    record_rate_limit(base_url, headers);
    if status >= 400 {
        record_rate_limited(base_url, status, headers, body);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::MAX_GITHUB_ERROR_MESSAGE_LEN;

    fn hm(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(
                reqwest::header::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                v.parse().unwrap(),
            );
        }
        h
    }

    #[test]
    fn error_message_drops_the_trailing_newline() {
        assert_eq!(
            error_message(b"Service Unavailable\n"),
            "Service Unavailable"
        );
    }

    #[test]
    fn error_message_keeps_inner_newlines() {
        assert_eq!(
            error_message(b"line one\nline two\r\n\n"),
            "line one\nline two"
        );
    }

    #[test]
    fn error_message_trims_before_truncating() {
        let body = format!("{}\n", "x".repeat(MAX_GITHUB_ERROR_MESSAGE_LEN));
        assert_eq!(
            error_message(body.as_bytes()),
            "x".repeat(MAX_GITHUB_ERROR_MESSAGE_LEN)
        );
    }

    #[test]
    fn cache_evicts_the_least_recently_used_entry() {
        let mut c = EtagCache::new(2);
        c.put("a", "ea".into(), Bytes::from_static(b"A"));
        c.put("b", "eb".into(), Bytes::from_static(b"B"));
        assert!(c.get("a").is_some()); // a is now newer than b
        c.put("c", "ec".into(), Bytes::from_static(b"C"));
        assert_eq!(c.len(), 2);
        assert!(c.contains("a") && c.contains("c") && !c.contains("b"));
    }

    #[test]
    fn cache_put_replaces_and_remove_forgets() {
        let mut c = EtagCache::new(2);
        c.put("a", "e1".into(), Bytes::from_static(b"1"));
        c.put("a", "e2".into(), Bytes::from_static(b"2"));
        assert_eq!(c.len(), 1);
        let (etag, body) = c.get("a").unwrap();
        assert_eq!((etag.as_str(), &body[..]), ("e2", b"2".as_slice()));
        c.remove("a");
        assert!(c.get("a").is_none());
    }

    #[test]
    fn records_remaining_and_reset_per_base_url() {
        let h = hm(&[
            ("x-ratelimit-remaining", "4321"),
            ("x-ratelimit-reset", "1000"),
        ]);
        record_rate_limit("http://t-records", &h);
        assert_eq!(
            rest_rate_limit("http://t-records"),
            Some(RestRateLimit {
                remaining: 4321,
                reset: 1000
            })
        );
        assert_eq!(rest_rate_limit("http://t-records-other"), None);
    }

    #[test]
    fn non_core_resources_are_not_recorded() {
        let h = hm(&[
            ("x-ratelimit-remaining", "10"),
            ("x-ratelimit-reset", "1000"),
            ("x-ratelimit-resource", "graphql"),
        ]);
        record_rate_limit("http://t-graphql", &h);
        assert_eq!(rest_rate_limit("http://t-graphql"), None);
        let h = hm(&[
            ("x-ratelimit-remaining", "10"),
            ("x-ratelimit-reset", "1000"),
            ("x-ratelimit-resource", "core"),
        ]);
        record_rate_limit("http://t-core", &h);
        assert!(rest_rate_limit("http://t-core").is_some());
    }

    fn paused(base: &str, now: i64) -> Option<i64> {
        rest_paused_until(base, now)
    }

    #[test]
    fn refusals_pause_until_retry_after_then_reset_when_exhausted_then_a_minute() {
        // Secondary limit: the primary window still has plenty and a far
        // reset, but Retry-After says 30 seconds.
        let h = hm(&[
            ("x-ratelimit-remaining", "4000"),
            ("x-ratelimit-reset", "9000"),
            ("retry-after", "30"),
        ]);
        record_rate_limited_at(
            "http://t-secondary",
            403,
            &h,
            "You have exceeded a secondary rate limit",
            1500,
        );
        assert_eq!(paused("http://t-secondary", 1500), Some(1530));
        assert_eq!(paused("http://t-secondary", 1530), None);

        // Primary limit: remaining 0, so the reset.
        let h = hm(&[
            ("x-ratelimit-remaining", "0"),
            ("x-ratelimit-reset", "2000"),
        ]);
        record_rate_limited_at("http://t-primary", 403, &h, "API rate limit exceeded", 1500);
        assert_eq!(paused("http://t-primary", 1500), Some(2000));

        // A 403 with only a far reset and a non-zero remaining: 60 seconds.
        let h = hm(&[
            ("x-ratelimit-remaining", "4000"),
            ("x-ratelimit-reset", "9000"),
        ]);
        record_rate_limited_at("http://t-neither", 403, &h, "rate limit", 1500);
        assert_eq!(paused("http://t-neither", 1500), Some(1560));
        // 429 with nothing.
        record_rate_limited_at("http://t-429", 429, &HeaderMap::new(), "", 1500);
        assert_eq!(paused("http://t-429", 1500), Some(1560));

        // An ordinary 403 and a non-core refusal are not rate limits.
        record_rate_limited_at(
            "http://t-plain403",
            403,
            &HeaderMap::new(),
            "Forbidden",
            1500,
        );
        assert_eq!(paused("http://t-plain403", 1500), None);
        let h = hm(&[("x-ratelimit-resource", "search")]);
        record_rate_limited_at("http://t-search", 403, &h, "rate limit", 1500);
        assert_eq!(paused("http://t-search", 1500), None);
    }

    #[test]
    fn a_later_ordinary_response_does_not_end_a_refusal_pause() {
        let base = "http://t-refusal-kept";
        record_rate_limited_at(base, 429, &hm(&[("retry-after", "100")]), "", 1000);
        record_rate_limit(
            base,
            &hm(&[
                ("x-ratelimit-remaining", "3999"),
                ("x-ratelimit-reset", "5000"),
            ]),
        );
        assert_eq!(paused(base, 1050), Some(1100));
        assert_eq!(paused(base, 1100), None);
    }

    #[test]
    fn within_one_window_the_smaller_remaining_wins() {
        let base = "http://t-order";
        let rec = |remaining: &str, reset: &str| {
            record_rate_limit(
                base,
                &hm(&[
                    ("x-ratelimit-remaining", remaining),
                    ("x-ratelimit-reset", reset),
                ]),
            )
        };
        rec("100", "1000");
        rec("200", "1000"); // an older response arriving late
        assert_eq!(rest_rate_limit(base).unwrap().remaining, 100);
        rec("4999", "4600"); // a new window replaces
        assert_eq!(
            rest_rate_limit(base),
            Some(RestRateLimit {
                remaining: 4999,
                reset: 4600
            })
        );
        rec("5", "1000"); // the previous window's response arriving late
        assert_eq!(
            rest_rate_limit(base),
            Some(RestRateLimit {
                remaining: 4999,
                reset: 4600
            })
        );
    }

    #[test]
    fn pause_boundaries() {
        let base = "http://t-pause";
        let set = |remaining| {
            let h = hm(&[
                ("x-ratelimit-remaining", remaining),
                ("x-ratelimit-reset", "1000"),
            ]);
            // A fresh window each time (smaller-wins applies within one).
            lock(limits()).remove(base);
            record_rate_limit(base, &h);
        };
        assert_eq!(rest_paused_until("http://t-pause-unseen", 0), None);
        set("500");
        assert_eq!(rest_paused_until(base, 900), None);
        set("499");
        assert_eq!(rest_paused_until(base, 900), Some(1000));
        assert_eq!(rest_paused_until(base, 999), Some(1000));
        assert_eq!(rest_paused_until(base, 1000), None);
        assert_eq!(rest_paused_until(base, 1001), None);
    }
}
