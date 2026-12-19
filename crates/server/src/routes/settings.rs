//! `GET`/`PUT /api/settings`: the server-wide settings (docs/design.md §23
//! "設定の保存", Issue #305): `auto_view_generated` and
//! `suggestion_ai_heading`, plus `ui_language` / `language` (§44).

use std::sync::{Arc, Mutex};

use axum::Json;
use axum::extract::State;
use tokio::sync::broadcast;

use serpiff_core::session::{SessionService, Settings, SettingsPatch};

use crate::blocking;
use crate::error::{ApiError, AppJson};
use crate::state::{AppState, Event};

/// `GET /api/settings`. Served from the outward listener (docs/design.md §91) the answer also
/// has `remote: true`, which is how the web knows it is a phone connection; the main listener's
/// answer has no `remote` field.
pub(crate) async fn get_settings(
    State(state): State<AppState>,
    remote: Option<axum::Extension<crate::remote::RemoteListener>>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let settings = blocking(&state.service, |service| service.settings()).await?;
    let mut body = serde_json::to_value(settings)
        .map_err(|e| ApiError::new(axum::http::StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if remote.is_some()
        && let Some(object) = body.as_object_mut()
    {
        object.insert("remote".to_string(), true.into());
    }
    Ok(Json(body))
}

/// `GET /api/language`: `{ "language": "en" | "ja" }`, the same value as `language` in
/// `GET /api/settings` (docs/design.md §44 「言語の決め方」). Outside the consent gate, because the
/// consent screen and the onboarding are shown in it before consent.
pub(crate) async fn get_language(
    State(state): State<AppState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let settings = blocking(&state.service, |service| service.settings()).await?;
    Ok(Json(serde_json::json!({ "language": settings.language })))
}

/// `PUT /api/settings`: a partial update (an absent field is left alone; an
/// unknown one is rejected); answers with the settings as they are
/// afterwards.
///
/// When a value actually changed: broadcasts [`Event::SettingsUpdated`] to
/// every session's SSE stream. When `auto_view_generated` itself changed,
/// also marks every session for GitHub Viewed sync (docs/design.md §23
/// "GitHub の Viewed 同期": which files are auto-viewed just changed;
/// `request_github_sync` itself skips a `local_branch` session) — the other
/// settings (the AI heading, `ui_language`) do not touch Viewed, so they do
/// not start a sync.
pub(crate) async fn put_settings(
    State(state): State<AppState>,
    AppJson(patch): AppJson<SettingsPatch>,
) -> Result<Json<Settings>, ApiError> {
    let (settings, viewed_changed) = apply_patch(&state.service, &state.events, patch).await?;
    if viewed_changed {
        // Bookkeeping only (failures are logged inside): must not fail the
        // settings write itself.
        let _ = crate::blocking_core(&state.service, |s| {
            s.request_github_sync_all();
            Ok(())
        })
        .await;
        state.github_sync.notify_one();
    }
    Ok(Json(settings))
}

/// Applies `patch` and, when a value actually changed, broadcasts
/// [`Event::SettingsUpdated`]; answers with the settings afterwards and whether
/// `auto_view_generated` itself changed. Shared by [`put_settings`] and the
/// app's [`LanguageControl`](crate::LanguageControl) (docs/design.md §44
/// "メニュー"), which writes `ui_language` without going through HTTP.
pub(crate) async fn apply_patch(
    service: &Arc<SessionService>,
    events: &broadcast::Sender<Event>,
    patch: SettingsPatch,
) -> Result<(Settings, bool), ApiError> {
    let applied = apply_patch_if(service, events, patch, None, || true).await?;
    Ok(applied.expect("an unconditional write is never skipped"))
}

/// [`apply_patch`] that holds `serial` (when given) for the whole write and writes only if
/// `proceed()` — asked while holding it — is true; `None` when skipped. The check and the write
/// are one step, so a caller can drop a write that a newer one has superseded.
pub(crate) async fn apply_patch_if(
    service: &Arc<SessionService>,
    events: &broadcast::Sender<Event>,
    patch: SettingsPatch,
    serial: Option<Arc<Mutex<()>>>,
    proceed: impl FnOnce() -> bool + Send + 'static,
) -> Result<Option<(Settings, bool)>, ApiError> {
    let written = blocking(service, move |service| {
        let _held = serial.as_ref().map(|m| m.lock().unwrap());
        if !proceed() {
            return Ok(None);
        }
        let (before, after) = service.update_settings(patch)?;
        Ok(Some((
            after,
            after != before,
            after.auto_view_generated != before.auto_view_generated,
        )))
    })
    .await?;
    let Some((settings, changed, viewed_changed)) = written else {
        return Ok(None);
    };
    if changed {
        let _ = events.send(Event::SettingsUpdated);
    }
    Ok(Some((settings, viewed_changed)))
}
