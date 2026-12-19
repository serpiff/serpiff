//! Refuses `/api/*` while the EULA and the privacy policy are not agreed to
//! (docs/design.md §22 「使用許諾契約書とプライバシーポリシーへの同意」 「止め方」).
//!
//! Layered by `crate::router` inside `auth::require_token` (so an unauthenticated
//! request still gets its 401) and before `.fallback(...)` (so static files are
//! never refused), the same way as the token check.

use std::sync::atomic::Ordering;

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use crate::error::ApiError;
use crate::state::AppState;

/// 403 `consent_required` for every request but `/api/consent`, `/api/onboarding` and
/// `/api/language` (called before consent; docs/design.md §22 「初回起動の案内」, §44 「言語の決め方」)
/// while `state.consent` says "not agreed". A no-op when `state.consent` is `None`.
pub(crate) async fn require_consent(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    let Some(accepted) = state.consent.as_deref() else {
        return next.run(request).await;
    };
    if accepted.load(Ordering::Acquire)
        || matches!(
            request.uri().path(),
            "/api/consent" | "/api/onboarding" | "/api/language"
        )
    {
        return next.run(request).await;
    }
    ApiError::new(
        StatusCode::FORBIDDEN,
        "agree to the license agreement and the privacy policy first",
    )
    .with_code("consent_required")
    .into_response()
}
