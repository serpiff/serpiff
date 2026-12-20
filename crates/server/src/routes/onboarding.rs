//! `/api/onboarding`: the first-run onboarding's record
//! (docs/design.md §22 「初回起動の案内」). Outside the consent gate, like
//! `/api/consent`, because the web calls it before consent.

use axum::Json;
use axum::extract::State;

use serpiff_core::onboarding::{self, OnboardingStatus};

use crate::blocking;
use crate::error::ApiError;
use crate::state::AppState;

/// `GET /api/onboarding`: `{ required, step }`; `step` is `"welcome"` or `"setup"`.
pub(crate) async fn get_onboarding(
    State(state): State<AppState>,
) -> Result<Json<OnboardingStatus>, ApiError> {
    let status = blocking(&state.service, |service| {
        onboarding::status(service.store())
    })
    .await?;
    Ok(Json(status))
}

/// `POST /api/onboarding` (no body): records the completion and answers like `GET`.
pub(crate) async fn post_onboarding(
    State(state): State<AppState>,
) -> Result<Json<OnboardingStatus>, ApiError> {
    let status = blocking(&state.service, |service| {
        onboarding::complete(service.store(), crate::now_unix())
    })
    .await?;
    Ok(Json(status))
}
