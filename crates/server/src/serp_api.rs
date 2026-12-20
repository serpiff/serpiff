//! Refuses `/api/*` requests from a `serp` whose API version differs from this
//! server's (docs/design.md §30 "`serp` とサーバーの版の食い違い", Issue #633).
//!
//! This is the backstop: the main check is `serp`'s own, against `server.json`.
//! A request without `X-Serpiff-Api` (the web, a browser, tests) passes. Layered
//! by `crate::router` inside `auth::require_token` and outside
//! `consent_gate::require_consent`.

use std::path::{Path, PathBuf};

use axum::extract::Request;
use axum::http::{Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serpiff_core::server_file::{CLI_ERRORS_PATH, SERP_API, SERP_API_HEADER, sibling_serp};

use crate::error::ApiError;

/// 409 `serp_api_mismatch` when `X-Serpiff-Api` is present and is not
/// [`SERP_API`] (a value that is not an unsigned integer counts as a
/// mismatch). `POST /api/cli-errors` is never checked, so `serp` can still show
/// its dialog when the versions differ (§30).
pub(crate) async fn require_matching_api(request: Request, next: Next) -> Response {
    let exempt = request.method() == Method::POST && request.uri().path() == CLI_ERRORS_PATH;
    if !exempt && let Some(value) = request.headers().get(SERP_API_HEADER) {
        let theirs = value.to_str().ok().and_then(|v| v.parse::<u32>().ok());
        if theirs != Some(SERP_API) {
            let exe = own_exe();
            return ApiError::new(
                StatusCode::CONFLICT,
                mismatch_message(theirs, exe.as_deref()),
            )
            .with_code("serp_api_mismatch")
            .into_response();
        }
    }
    next.run(request).await
}

/// Our own executable. Not on Windows, where `canonicalize` yields a `\\?\`
/// path. Elsewhere through symlinks to the real file (same as
/// `launch_target_of_current_exe` in `crates/cli`): started via a symlink, the
/// directory next to the link is not the app's, and it could point at the very
/// old `serp` that was just refused.
fn own_exe() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    if cfg!(windows) {
        Some(exe)
    } else {
        Some(exe.canonicalize().unwrap_or(exe))
    }
}

/// The 409 `error` text. `theirs` is `None` for a value that is not an
/// integer: the raw value is never echoed (it could be long or contain control
/// characters), it is shown as `unknown`.
fn mismatch_message(theirs: Option<u32>, exe: Option<&Path>) -> String {
    let n = theirs.map_or_else(|| "unknown".to_string(), |n| n.to_string());
    let mut message = format!("serp (API {n}) does not match this serpiff (API {SERP_API}).");
    let serp: Option<PathBuf> = exe.and_then(sibling_serp);
    if let Some(serp) = serp {
        message.push_str(&format!(
            " Use the serp inside the running app: {}",
            serp.display()
        ));
    }
    message
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_without_a_sibling_serp_omits_the_hint() {
        assert_eq!(
            mismatch_message(Some(0), None),
            format!("serp (API 0) does not match this serpiff (API {SERP_API}).")
        );
        assert_eq!(
            mismatch_message(None, Some(Path::new("/nonexistent/dir/serpiff"))),
            format!("serp (API unknown) does not match this serpiff (API {SERP_API}).")
        );
    }

    #[test]
    fn message_with_a_sibling_serp_names_it() {
        let tmp = tempfile::tempdir().unwrap();
        let exe = tmp.path().join("serpiff");
        let serp = serpiff_core::server_file::sibling_serp_candidate(&exe).unwrap();
        std::fs::write(&serp, b"").unwrap();
        assert_eq!(
            mismatch_message(Some(7), Some(&exe)),
            format!(
                "serp (API 7) does not match this serpiff (API {SERP_API}). Use the serp inside the running app: {}",
                serp.display()
            )
        );
    }
}
