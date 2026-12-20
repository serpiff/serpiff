//! `/api/consent`: consent to the EULA and the privacy policy
//! (docs/design.md §22 「使用許諾契約書とプライバシーポリシーへの同意」).
//! While consent is missing, `crate::consent_gate` refuses every other `/api/*`
//! except `/api/onboarding`, which the web calls before consent.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::Deserialize;

use serpiff_core::consent::{self, AcceptError, ConsentStatus, Versions};
use serpiff_core::onboarding;

use crate::blocking;
use crate::error::{ApiError, AppJson};
use crate::state::AppState;

/// Held across a consent write and the gate flag it decides, so a `POST` and a `DELETE`
/// that race cannot leave the flag and the DB disagreeing (POST writes, DELETE writes and
/// closes, POST opens: gate open, DB withdrawn). One lock for the process: the DB and the
/// flag are the process's alone, and these writes are rare.
static CONSENT_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Records `status` in the gate flag (when the gate is on). Call with [`CONSENT_WRITE`] held.
fn set_gate(flag: &Option<std::sync::Arc<std::sync::atomic::AtomicBool>>, status: &ConsentStatus) {
    if let Some(accepted) = flag {
        accepted.store(!status.required, std::sync::atomic::Ordering::Release);
    }
}

/// `GET /api/consent`: `{ required, eula_version, privacy_version, accepted }`.
pub(crate) async fn get_consent(
    State(state): State<AppState>,
) -> Result<Json<ConsentStatus>, ApiError> {
    let status = blocking(&state.service, |service| {
        consent::status(service.store(), consent::current_versions())
    })
    .await?;
    Ok(Json(status))
}

#[derive(Debug, Deserialize)]
pub(crate) struct AcceptBody {
    eula_version: u32,
    privacy_version: u32,
}

/// `POST /api/consent` `{ eula_version, privacy_version }` (the versions the
/// screen showed): records the agreement when they are the current ones and
/// answers like `GET`; otherwise 409 `stale_version`. The first record ever
/// (no readable consent record before, and no registered repository) also writes
/// the onboarding's `started_at` first, unless one exists. When the last record is
/// already for the current versions (and not withdrawn) nothing is recorded and the
/// answer is the same 200, so two windows agreeing at once leave one record
/// (docs/design.md §89); the gate flag is set either way.
pub(crate) async fn post_consent(
    State(state): State<AppState>,
    AppJson(body): AppJson<AcceptBody>,
) -> Result<Json<ConsentStatus>, ApiError> {
    let shown = Versions {
        eula: body.eula_version,
        privacy: body.privacy_version,
    };
    let flag = state.consent.clone();
    let result = blocking(&state.service, move |service| {
        let _guard = CONSENT_WRITE.lock().unwrap_or_else(|e| e.into_inner());
        let store = service.store();
        let current = consent::current_versions();
        let now = crate::now_unix();
        // The very first record starts the onboarding (docs/design.md §22 「初回起動の案内」).
        // Written BEFORE the consent so a failure here records no consent, and a retry
        // after a failure in between stays consistent (`started_at` without any consent
        // is still "required, welcome"). A stale post (409) writes nothing.
        // Not for someone who registered repositories before any agreement was asked for (v0.1.0):
        // they used a version before the onboarding.
        if shown == current && consent::load_records(store)?.is_empty() && !store.has_repos()? {
            onboarding::begin_if_absent(store, now)?;
        }
        let result = consent::accept(store, current, shown, now)?;
        if let Ok(status) = &result {
            set_gate(&flag, status);
        }
        Ok(result)
    })
    .await?;
    match result {
        Ok(status) => {
            if state.consent.is_some() && !status.required {
                // The automatic language server update check (§8 「入っている言語サーバーの更新」)
                // withheld its requests until now: wake it instead of waiting for its hourly look.
                state.lsp_updates.wake_after_consent();
            }
            Ok(Json(status))
        }
        Err(AcceptError::StaleVersion) => Err(ApiError::new(
            StatusCode::CONFLICT,
            "the agreement documents changed; reload and read them again",
        )
        .with_code("stale_version")),
    }
}

/// `DELETE /api/consent`: withdraws the agreement (the user declined after having
/// agreed; docs/design.md §22) and answers like `GET` (`required: true`). The
/// record gets `withdrawn_at` and stays as history. The gate closes again, so other
/// `/api/*` answer 403 `consent_required` until the next `POST`. Nothing to withdraw
/// is not an error.
pub(crate) async fn delete_consent(
    State(state): State<AppState>,
) -> Result<Json<ConsentStatus>, ApiError> {
    let flag = state.consent.clone();
    let status = blocking(&state.service, move |service| {
        let _guard = CONSENT_WRITE.lock().unwrap_or_else(|e| e.into_inner());
        let status = consent::withdraw(
            service.store(),
            consent::current_versions(),
            crate::now_unix(),
        )?;
        set_gate(&flag, &status);
        Ok(status)
    })
    .await?;
    Ok(Json(status))
}
