//! Same-origin check for `/api/*` (docs/design.md §3 "ブラウザの別サイトからの
//! 要求", Issue #219): a page open in the user's browser on another site must
//! not be able to drive this server, startup token or not. Simple requests
//! (`no-cors` GET, `text/plain` POST) need no preflight and reach the routes,
//! and a DNS-rebinding page is even same-origin to them, so the checks look
//! at what the browser itself sets: `Host`, `Sec-Fetch-Site` and `Origin`.
//!
//! Applied by `crate::router` as a `middleware::from_fn` layer onto
//! `routes::router()`, outside `auth::require_token` and before the static
//! fallback is added, so a cross-site request gets a 403 before any token
//! check, and static files are never checked (see `crate::router`).

use axum::extract::Request;
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use crate::error::ApiError;

const SEC_FETCH_SITE: &str = "sec-fetch-site";

/// Rejects with a 403 (`ApiError`) a request whose `Host` is not loopback
/// (d1), whose `Sec-Fetch-Site` is `cross-site` / `same-site` (d2), or — for
/// a method other than GET / HEAD / OPTIONS — whose `Origin` is not
/// `http://` + `Host` (d3). A missing `Host` / `Sec-Fetch-Site` / `Origin`
/// passes (CLI, `oneshot` tests, old browsers), except that a mutating request
/// with an `Origin` but no `Host` is refused by d3 (nothing to match it
/// against). A header that is not UTF-8 is refused.
pub(crate) async fn require_same_origin(request: Request, next: Next) -> Response {
    match check(request.method(), request.headers()) {
        Ok(()) => next.run(request).await,
        Err(e) => e.into_response(),
    }
}

fn check(method: &Method, headers: &HeaderMap) -> Result<(), ApiError> {
    let forbidden = |message: &str| ApiError::new(StatusCode::FORBIDDEN, message);

    // d1: DNS rebinding.
    let host = host_header(headers)?;
    if let Some(host) = host
        && !is_loopback_host(host)
    {
        return Err(forbidden("Host is not a loopback address"));
    }

    // d2: another site, or another port of this one (Storybook, §21).
    check_fetch_site(headers)?;

    // d3: browsers that send no `Sec-Fetch-*`.
    check_origin(method, headers, host, "http", false)
}

/// The `Host` header as text; `None` when absent, an error when not UTF-8.
fn host_header(headers: &HeaderMap) -> Result<Option<&str>, ApiError> {
    match headers.get(header::HOST) {
        None => Ok(None),
        Some(v) => v
            .to_str()
            .map(Some)
            .map_err(|_| ApiError::new(StatusCode::FORBIDDEN, "Host is not valid UTF-8")),
    }
}

/// d2 (and e2): refuses `Sec-Fetch-Site: cross-site` / `same-site`.
fn check_fetch_site(headers: &HeaderMap) -> Result<(), ApiError> {
    let forbidden = |message: &str| ApiError::new(StatusCode::FORBIDDEN, message);
    if let Some(v) = headers.get(SEC_FETCH_SITE) {
        let site = v
            .to_str()
            .map_err(|_| forbidden("Sec-Fetch-Site is not valid UTF-8"))?;
        if site.eq_ignore_ascii_case("cross-site") || site.eq_ignore_ascii_case("same-site") {
            return Err(forbidden("cross-site requests are not allowed"));
        }
    }
    Ok(())
}

/// d3 (and e3): for a method other than GET / HEAD / OPTIONS, an `Origin` must equal
/// `<scheme>://` + `Host`. No `Origin` passes, unless `required` (a WebSocket upgrade on the
/// outward listener, which is a GET but must not come from another site): then every method needs
/// one.
fn check_origin(
    method: &Method,
    headers: &HeaderMap,
    host: Option<&str>,
    scheme: &str,
    required: bool,
) -> Result<(), ApiError> {
    let forbidden = |message: &str| ApiError::new(StatusCode::FORBIDDEN, message);
    if required && !headers.contains_key(header::ORIGIN) {
        return Err(forbidden("a WebSocket needs an Origin"));
    }
    if (required || !matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS))
        && let Some(v) = headers.get(header::ORIGIN)
    {
        let origin = v
            .to_str()
            .map_err(|_| forbidden("Origin is not valid UTF-8"))?;
        // Without a `Host` there is nothing to match the `Origin` against.
        if host.is_none_or(|host| origin != format!("{scheme}://{host}")) {
            return Err(forbidden("Origin does not match Host"));
        }
    }
    Ok(())
}

/// The outward listener's version of [`require_same_origin`] (docs/design.md §91 「外向けの同一
/// オリジンの検査」): e1 `Host` must be a `*.ts.net` name (loopback, an IP and a missing `Host`
/// are refused), e2 as d2, e3 as d3 with `https://` (TLS ends in `tailscale serve`).
pub(crate) async fn require_remote_same_origin(
    axum::extract::State(hub): axum::extract::State<std::sync::Arc<crate::remote::RemoteHub>>,
    request: Request,
    next: Next,
) -> Response {
    match check_remote(
        request.method(),
        request.headers(),
        hub.url_host().as_deref(),
    ) {
        Ok(()) => next.run(request).await,
        Err(e) => e.into_response(),
    }
}

/// `url_host`: the host name of the saved Tailscale URL, lower case. When there is one the `Host`
/// must be that name (e1); otherwise any `*.ts.net` name passes.
fn check_remote(
    method: &Method,
    headers: &HeaderMap,
    url_host: Option<&str>,
) -> Result<(), ApiError> {
    let host = host_header(headers)?;
    // e1.
    let host_ok = match (host, url_host) {
        (Some(host), Some(expected)) => {
            // Both, as §91 e1 says: the saved URL is validated to be `*.ts.net` when it's
            // written, but this check must not depend on that.
            is_tailnet_host(host)
                && host_name(host).is_some_and(|name| name.eq_ignore_ascii_case(expected))
        }
        (Some(host), None) => is_tailnet_host(host),
        (None, _) => false,
    };
    if !host_ok {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            if url_host.is_some() {
                "Host is not the saved Tailscale URL's host"
            } else {
                "Host is not a tailnet (*.ts.net) name"
            },
        ));
    }
    // e2.
    check_fetch_site(headers)?;
    // e3. A WebSocket upgrade is a GET, which a browser does not tie to the page's site, so its
    // `Origin` is required and must match (docs/design.md §98 「チャットの WebSocket の検査」).
    check_origin(
        method,
        headers,
        host,
        "https",
        is_websocket_upgrade(headers),
    )
}

/// Whether the request asks for a WebSocket (`Upgrade: websocket`).
fn is_websocket_upgrade(headers: &HeaderMap) -> bool {
    headers
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
}

/// The name of a `Host` header value (`name[:port]`, no IPv6 literal); `None` for a bad port.
fn host_name(host: &str) -> Option<&str> {
    match host.rsplit_once(':') {
        Some((name, port)) if port.is_empty() || port.bytes().all(|b| b.is_ascii_digit()) => {
            Some(name)
        }
        Some(_) => None,
        None => Some(host),
    }
}

/// Whether a `Host` header value (`name[:port]`) names a host under `.ts.net`.
pub(crate) fn is_tailnet_host(host: &str) -> bool {
    let Some(name) = host_name(host) else {
        return false;
    };
    let name = name.to_ascii_lowercase();
    name.strip_suffix(".ts.net").is_some_and(|label| {
        !label.is_empty()
            && !label.starts_with('.')
            && !label.ends_with('.')
            && !label.contains("..")
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
    })
}

/// Whether a `Host` header value (`name[:port]`, an IPv6 name in brackets)
/// names this machine's loopback.
pub(crate) fn is_loopback_host(host: &str) -> bool {
    let name = if let Some(rest) = host.strip_prefix('[') {
        match rest.split_once(']') {
            Some((inner, after)) if after.is_empty() || is_port(after) => {
                return inner == "::1";
            }
            _ => return false,
        }
    } else {
        match host.rsplit_once(':') {
            Some((name, port)) if port.is_empty() || port.bytes().all(|b| b.is_ascii_digit()) => {
                name
            }
            Some(_) => return false,
            None => host,
        }
    };
    name == "127.0.0.1" || name.eq_ignore_ascii_case("localhost")
}

/// `":8080"`.
fn is_port(s: &str) -> bool {
    s.strip_prefix(':')
        .is_some_and(|p| p.bytes().all(|b| b.is_ascii_digit()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_remote_websocket_upgrade_needs_a_matching_origin() {
        let headers = |origin: Option<&str>, upgrade: bool| {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, "mac.ts.net".parse().unwrap());
            if upgrade {
                h.insert(header::UPGRADE, "WebSocket".parse().unwrap());
            }
            if let Some(origin) = origin {
                h.insert(header::ORIGIN, origin.parse().unwrap());
            }
            h
        };
        let check = |h: &HeaderMap| check_remote(&Method::GET, h, None);
        assert!(
            check(&headers(None, false)).is_ok(),
            "a plain GET needs none"
        );
        assert!(check(&headers(None, true)).is_err());
        assert!(check(&headers(Some("https://evil.example"), true)).is_err());
        assert!(check(&headers(Some("http://mac.ts.net"), true)).is_err());
        assert!(check(&headers(Some("https://mac.ts.net"), true)).is_ok());
        // The main listener's check is not changed.
        assert!(check_origin(&Method::GET, &headers(None, true), None, "http", false).is_ok());
    }

    #[test]
    fn tailnet_hosts() {
        for host in ["mac.tail1234.ts.net", "Mac.Tail.ts.net:443", "a.ts.net"] {
            assert!(is_tailnet_host(host), "{host}");
        }
        for host in [
            "ts.net",
            ".ts.net",
            "127.0.0.1",
            "localhost",
            "evil.example",
            "mac.ts.net.evil.example",
            "mac.ts.net.",
            "mac.ts.net:abc",
            "[::1]",
            "a b.ts.net",
            "a@b.ts.net",
            "",
        ] {
            assert!(!is_tailnet_host(host), "{host}");
        }
    }

    #[test]
    fn loopback_hosts() {
        for host in [
            "127.0.0.1",
            "127.0.0.1:5173",
            "localhost",
            "localhost:8080",
            "LOCALHOST:1",
            "[::1]",
            "[::1]:8080",
        ] {
            assert!(is_loopback_host(host), "{host}");
        }
        for host in [
            "evil.example",
            "evil.example:8080",
            "127.0.0.1.evil.example",
            "localhost.evil.example",
            "0.0.0.0:8080",
            "[::2]",
            "[::1]x",
            "127.0.0.1:abc",
            "::1",
            "",
        ] {
            assert!(!is_loopback_host(host), "{host}");
        }
    }
}
