//! Startup-token protection for `/api/*` (docs/design.md §17 "起動トークン"):
//! `crates/app`'s embedded server generates a random token per launch and
//! requires it on every API request, so a page that isn't the app's own
//! window (or a browser tab someone points at the port out of curiosity)
//! can't drive it. The CLI's own `serve` has no token by default (`None`),
//! preserving today's behavior — `--token` opts a CLI run into the same
//! check, for testing the app's protection in a browser (see `src/main.rs`).
//!
//! Applied by `crate::router` as a `middleware::from_fn_with_state` layered
//! onto `routes::router()` only, *before* that router's `.fallback(...)` is
//! added — axum's `Router::layer` only wraps routes already registered at
//! the time it's called (see its own doc), so static files and the SPA
//! fallback (added afterward) are never checked, token set or not.

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use crate::error::ApiError;
use crate::state::AppState;

/// The header a client (in practice, `web/src/api/client.ts`) sends the
/// token on. `HeaderMap` lookups are case-insensitive, so this lowercase
/// spelling matches `X-Serpiff-Token` as sent.
const TOKEN_HEADER: &str = "x-serpiff-token";

/// The query parameter `EventSource` (SSE, `web/src/api/events.ts`) sends
/// the token on instead, since it can't set a custom header.
const TOKEN_QUERY_PARAM: &str = "token";

/// Rejects the request with a 401 (this API's uniform `{"error": "..."}"`
/// shape, via [`ApiError`]) unless it carries `state.auth_token` via the
/// `X-Serpiff-Token` header or a `?token=` query parameter. A no-op —
/// every request passes through — when `state.auth_token` is `None`.
pub(crate) async fn require_token(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    let Some(expected) = state.auth_token.as_deref() else {
        return next.run(request).await;
    };

    let header_matches = request
        .headers()
        .get(TOKEN_HEADER)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value == expected);

    // Short-circuits on a header match so a well-formed request never pays
    // for parsing the query string too.
    let authorized = header_matches
        || request
            .uri()
            .query()
            .is_some_and(|query| query_token_matches(query, expected));

    if authorized {
        next.run(request).await
    } else {
        ApiError::new(StatusCode::UNAUTHORIZED, "unauthorized").into_response()
    }
}

/// The token a request carries: the `X-Serpiff-Token` header, else the first `token` query
/// parameter. `None` when it has neither (or the header is not text). Shared with the remote
/// listener's per-device check (docs/design.md §91 「認証」).
pub(crate) fn request_token(request: &Request) -> Option<String> {
    if let Some(value) = request.headers().get(TOKEN_HEADER) {
        return value.to_str().ok().map(str::to_string);
    }
    form_urlencoded::parse(request.uri().query()?.as_bytes())
        .find(|(key, _)| key == TOKEN_QUERY_PARAM)
        .map(|(_, value)| value.into_owned())
}

/// Parses `query` as `application/x-www-form-urlencoded` pairs (not a
/// substring match — `token=wrong&other=…&real_token=<expected>` must not
/// match) and checks whether any `token` key's value equals `expected`.
fn query_token_matches(query: &str, expected: &str) -> bool {
    form_urlencoded::parse(query.as_bytes())
        .any(|(key, value)| key == TOKEN_QUERY_PARAM && value == expected)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_token_matches_finds_the_token_key_among_others() {
        assert!(query_token_matches("a=1&token=secret&b=2", "secret"));
    }

    #[test]
    fn query_token_matches_does_not_substring_match() {
        // A naive `query.contains("token=secret")` would wrongly accept
        // this: `realtoken=secret` contains that substring, but its KEY is
        // `realtoken`, not `token`.
        assert!(!query_token_matches("x=1&realtoken=secret", "secret"));
    }

    #[test]
    fn query_token_matches_is_false_when_absent() {
        assert!(!query_token_matches("a=1&b=2", "secret"));
    }
}
