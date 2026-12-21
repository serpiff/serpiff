//! Remote access from a phone (docs/design.md §91): the management API on the MAIN router
//! (settings, pairing code, devices — never on the outward listener, so a phone cannot add a
//! device), the unauthenticated `POST /api/remote/pair` of the outward listener, and the
//! `remote_forbidden` answer for everything it does not serve.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};

use serpiff_core::store::{DEFAULT_REMOTE_PORT, RemoteSettings};

use crate::blocking;
use crate::error::{ApiError, AppJson, AppPath};
use crate::state::AppState;

/// The 403 of every `/api/*` request the outward listener does not serve, whatever the method.
/// The web reads `code` to hide what the phone cannot do (docs/design.md §91 「返す API」).
pub(crate) async fn forbidden() -> ApiError {
    ApiError::new(
        StatusCode::FORBIDDEN,
        "this API is not available over remote access",
    )
    .with_code("remote_forbidden")
}

/// The settings plus the listener's state, as `GET`/`PUT /api/remote/settings` answer.
async fn settings_body(state: &AppState) -> Result<Value, ApiError> {
    let settings = blocking(&state.service, |s| s.store().remote_settings()).await?;
    let status = state.remote.status();
    Ok(json!({
        "enabled": settings.enabled,
        "port": settings.port,
        "default_port": DEFAULT_REMOTE_PORT,
        "url": settings.url,
        "listening": status.listening,
        "listener_error": status.error,
    }))
}

/// `GET /api/remote/settings`: `{ enabled, port, default_port, url, listening, listener_error }`.
/// `listener_error` is the text of the last failed bind (the port taken), `null` otherwise.
pub(crate) async fn get_settings(State(state): State<AppState>) -> Result<Json<Value>, ApiError> {
    Ok(Json(settings_body(&state).await?))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SettingsPatch {
    enabled: Option<bool>,
    port: Option<u16>,
    /// An empty string clears it.
    url: Option<String>,
}

/// `PUT /api/remote/settings`: a partial update; starts, stops or moves the outward listener at
/// once (no restart). Answers like `GET`, so a failed bind shows in `listener_error`.
pub(crate) async fn put_settings(
    State(state): State<AppState>,
    AppJson(patch): AppJson<SettingsPatch>,
) -> Result<Json<Value>, ApiError> {
    let bad = |message: &str| ApiError::new(StatusCode::BAD_REQUEST, message);
    if let Some(port) = patch.port
        && port < 1024
    {
        return Err(bad("port must be 1024 or higher"));
    }
    let url = match patch.url.as_deref().map(str::trim) {
        None => None,
        Some("") => Some(None),
        Some(url) => {
            let url = url.trim_end_matches('/');
            if !crate::remote::is_saveable_remote_url(url) {
                return Err(bad("url must be an https:// URL of a *.ts.net host"));
            }
            Some(Some(url.to_string()))
        }
    };
    state
        .remote
        .update(&state, move |settings| {
            if let Some(enabled) = patch.enabled {
                settings.enabled = enabled;
            }
            if let Some(port) = patch.port {
                settings.port = port;
            }
            if let Some(url) = url {
                settings.url = url;
            }
        })
        .await?;
    Ok(Json(settings_body(&state).await?))
}

/// `POST /api/remote/pairing-code`: a fresh one-time code (the old one stops working):
/// `{ code, expires_at, pair_url }`. `pair_url` is `<url>/pair#code=<code>` when the Tailscale URL
/// is set, `null` otherwise.
pub(crate) async fn post_pairing_code(
    State(state): State<AppState>,
) -> Result<Json<Value>, ApiError> {
    let settings: RemoteSettings =
        blocking(&state.service, |s| s.store().remote_settings()).await?;
    let issued = state.remote.issue_code();
    let pair_url = settings
        .url
        .map(|url| format!("{url}/pair#code={}", issued.code));
    Ok(Json(json!({
        "code": issued.code,
        "expires_at": issued.expires_at,
        "pair_url": pair_url,
    })))
}

/// `DELETE /api/remote/pairing-code`: invalidates the issued code (the dialog's Cancel). 204,
/// also when there is no code.
pub(crate) async fn delete_pairing_code(State(state): State<AppState>) -> StatusCode {
    state.remote.drop_code();
    StatusCode::NO_CONTENT
}

/// `GET /api/remote/pairing-code`: the last code and what became of it (docs/design.md §91
/// 「ペアリングのコードの状態」): `{ code, state: "active" | "used" | "none", device }`. `device` is
/// `{ id, name }` once a device was saved with the code (`used` before that: `null`); `none` has
/// neither `code` nor `device`.
pub(crate) async fn get_pairing_code(State(state): State<AppState>) -> Json<Value> {
    use crate::remote::CodeStatus;
    Json(match state.remote.code_status() {
        CodeStatus::None => json!({ "code": null, "state": "none", "device": null }),
        CodeStatus::Active { code } => json!({ "code": code, "state": "active", "device": null }),
        CodeStatus::Used { code, device } => json!({
            "code": code,
            "state": "used",
            "device": device.map(|(id, name)| json!({ "id": id, "name": name })),
        }),
    })
}

/// `GET /api/remote/devices`: `{ devices: [{ id, name, created_at, last_used_at }] }`.
pub(crate) async fn list_devices(State(state): State<AppState>) -> Result<Json<Value>, ApiError> {
    let devices = blocking(&state.service, |s| s.store().list_remote_devices()).await?;
    Ok(Json(json!({ "devices": devices })))
}

/// `DELETE /api/remote/devices/{id}`: revokes a device; its next request is a 401. 204, or 404.
pub(crate) async fn delete_device(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<StatusCode, ApiError> {
    let removed = blocking(&state.service, move |s| s.store().delete_remote_device(id)).await?;
    if removed {
        state.remote.revoke_device(id);
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::new(StatusCode::NOT_FOUND, "device not found"))
    }
}

/// Reads the state (docs/design.md §91 「tailscale serve の実行」) with the saved port.
async fn tailscale_report(state: &AppState) -> Result<crate::tailscale::Report, ApiError> {
    let (_, report) = tailscale_read(state).await?;
    Ok(report)
}

/// The CLI (if found), its state now, and the saved port.
async fn tailscale_read(
    state: &AppState,
) -> Result<(Option<std::path::PathBuf>, crate::tailscale::Report), ApiError> {
    let port = blocking(&state.service, |s| s.store().remote_settings())
        .await?
        .port;
    let cli = state.tailscale.find();
    let report =
        crate::tailscale::read_state(cli.as_deref(), state.tailscale.timeout(), port).await;
    Ok((cli, report))
}

/// `GET /api/remote/tailscale`: `{ state, cli, host, url, target, message }`. 200 even when the CLI
/// is missing (`state: "not_found"`).
pub(crate) async fn get_tailscale(State(state): State<AppState>) -> Result<Json<Value>, ApiError> {
    Ok(Json(json!(tailscale_report(&state).await?)))
}

/// What a serve action starts from: the lock held, the CLI, the saved port, and the state, which
/// must be `needed` (409 `tailscale_not_ready` otherwise).
struct Prepared<'a> {
    _serial: tokio::sync::MutexGuard<'a, ()>,
    cli: std::path::PathBuf,
    port: u16,
}

async fn prepare_tailscale_action(
    state: &AppState,
    needed: crate::tailscale::State,
) -> Result<Prepared<'_>, ApiError> {
    let serial = state.tailscale.action_lock.lock().await;
    let port = blocking(&state.service, |s| s.store().remote_settings())
        .await?
        .port;
    let cli = state.tailscale.find();
    let before =
        crate::tailscale::read_state(cli.as_deref(), state.tailscale.timeout(), port).await;
    match cli {
        Some(cli) if before.state == needed => Ok(Prepared {
            _serial: serial,
            cli,
            port,
        }),
        _ => Err(ApiError::new(
            StatusCode::CONFLICT,
            format!(
                "tailscale is {}, not {}",
                before.state.as_str(),
                needed.as_str()
            ),
        )
        .with_code("tailscale_not_ready")),
    }
}

fn tailscale_failed(message: String) -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, message).with_code("tailscale_failed")
}

/// `POST /api/remote/tailscale/serve`: `tailscale serve --bg <port>` when the state is `off` (409
/// `tailscale_not_ready` otherwise, 502 `tailscale_failed` when the CLI fails). Saves
/// `https://<host>` as the URL when none is set and the state read again is `serving`. Answers
/// like `GET`, read again.
pub(crate) async fn post_tailscale_serve(
    State(state): State<AppState>,
) -> Result<Json<Value>, ApiError> {
    let run = prepare_tailscale_action(&state, crate::tailscale::State::Off).await?;
    let timeout = state.tailscale.timeout();
    crate::tailscale::serve_bg(&run.cli, timeout, run.port)
        .await
        .map_err(tailscale_failed)?;
    let after = crate::tailscale::read_state(Some(&run.cli), timeout, run.port).await;
    if after.state == crate::tailscale::State::Serving
        && let Some(url) = after.url.clone()
        && crate::remote::is_saveable_remote_url(&url)
    {
        // A URL the user set (even a different one) is not overwritten, so `update` is not called
        // then. (`update` goes through the listener re-apply: with access off it drops an issued
        // pairing code; with the listener already on the same port it does nothing.) The check
        // inside is for a PUT that lands in between.
        let empty = blocking(&state.service, |s| s.store().remote_settings())
            .await?
            .url
            .is_none();
        if empty {
            state
                .remote
                .update(&state, move |settings| {
                    if settings.url.is_none() {
                        settings.url = Some(url);
                    }
                })
                .await?;
        }
    }
    Ok(Json(json!(after)))
}

/// `DELETE /api/remote/tailscale/serve`: `tailscale serve --https=443 --set-path=/ off` when the
/// state is `serving` (409 / 502 as for `POST`). Answers like `GET`, read again. A success also
/// drops the issued pairing code, whatever port the saved URL has; a failure or a 409 keeps it.
/// Paired devices stay.
pub(crate) async fn delete_tailscale_serve(
    State(state): State<AppState>,
) -> Result<Json<Value>, ApiError> {
    let run = prepare_tailscale_action(&state, crate::tailscale::State::Serving).await?;
    let timeout = state.tailscale.timeout();
    crate::tailscale::serve_off(&run.cli, timeout)
        .await
        .map_err(tailscale_failed)?;
    state.remote.drop_code();
    Ok(Json(json!(
        crate::tailscale::read_state(Some(&run.cli), timeout, run.port).await
    )))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PairBody {
    code: String,
    #[serde(default)]
    device_name: String,
}

/// `POST /api/remote/pair` `{ code, device_name }` → `{ token }`: the only route of the outward
/// listener that needs no token (`remote::require_device_token` lets exactly it through). The code is used up by a success
/// (and remembered with the saved device for `GET /api/remote/pairing-code`, docs/design.md §91
/// 「ペアリングのコードの状態」); five wrong ones in a row invalidate it. A wrong, used, expired or
/// invalidated code all answer 400 `invalid_pairing_code`.
pub(crate) async fn pair(
    State(state): State<AppState>,
    AppJson(body): AppJson<PairBody>,
) -> Result<Json<Value>, ApiError> {
    let Some(serial) = state.remote.redeem_code(&body.code) else {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "the pairing code is wrong or expired",
        )
        .with_code("invalid_pairing_code"));
    };
    let name: String = body
        .device_name
        .chars()
        .filter(|c| {
            !c.is_control()
                // Bidi controls and zero-width characters: they can disguise a name.
                && !matches!(*c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{200B}'..='\u{200F}' | '\u{FEFF}')
        })
        .collect::<String>()
        .trim()
        .chars()
        .take(64)
        .collect();
    let name = if name.is_empty() {
        "Phone".to_string()
    } else {
        name
    };
    let token = crate::remote::new_token();
    let hash = crate::remote::hash_token(&token);
    // The code is already used up: a failure here needs a new one (and reads as `none`). Saving and
    // recording the result run in a spawned task, so that a request cut off meanwhile (its future
    // dropped) cannot leave the code `Saving` forever; a panic of the task counts as a failure.
    let service = state.service.clone();
    let remote = state.remote.clone();
    let saved = name.clone();
    let task = tokio::spawn(async move {
        match crate::blocking_core(&service, move |s| {
            s.store().add_remote_device(&saved, &hash)
        })
        .await
        {
            Ok(id) => {
                remote.finish_pairing(serial, id, name);
                Ok(())
            }
            Err(e) => {
                remote.fail_pairing(serial);
                Err(e)
            }
        }
    });
    let saved = match task.await {
        Ok(result) => result,
        Err(join_err) => {
            state.remote.fail_pairing(serial);
            Err(serpiff_core::Error::Internal(format!(
                "pairing task failed: {join_err}"
            )))
        }
    };
    saved.map_err(|e| {
        tracing::error!(error = ?e, "could not store the paired device");
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "could not save the device; create a new pairing code and try again",
        )
        .with_code("pairing_failed")
    })?;
    Ok(Json(json!({ "token": token })))
}

// -- Web Push (docs/design.md §97): the outward listener only, one's own device only. ----------

use axum::Extension;
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serpiff_core::store::{PushKinds, PushSaved, PushSubscription, RemoteDevice};

use crate::web_push;

/// `{ vapid_public_key, subscribed, kinds, error }`, the answer of `GET` and `PUT /api/remote/push`
/// (`error`: the device row's last send error, `410 expired`, or `null`).
async fn push_body(state: &AppState, device: i64) -> Result<Value, ApiError> {
    let vapid = web_push::vapid(state).await.map_err(|e| {
        tracing::error!(error = %e, "no VAPID key");
        ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e)
    })?;
    let push = blocking(&state.service, move |s| s.store().get_device_push(device))
        .await?
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "device not found"))?;
    Ok(json!({
        "vapid_public_key": vapid.public_key,
        "subscribed": push.subscription.is_some(),
        "kinds": push.kinds,
        "error": push.error,
    }))
}

/// `GET /api/remote/push`: `{ vapid_public_key, subscribed, kinds, error }` of the calling device
/// (`error`: the row's last send error, `410 expired`, or `null`; the phone reads it to tell a
/// subscription the delivery service dropped from one that was never saved).
pub(crate) async fn get_push(
    State(state): State<AppState>,
    Extension(device): Extension<RemoteDevice>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(push_body(&state, device.id).await?))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SubscriptionBody {
    endpoint: String,
    keys: SubscriptionKeys,
    /// `PushSubscription.toJSON()` carries it (`null` mostly); it is not kept.
    #[serde(default, rename = "expirationTime")]
    _expiration_time: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SubscriptionKeys {
    p256dh: String,
    auth: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PushPut {
    /// `null` (or absent): the subscription stays, only the kinds change.
    #[serde(default)]
    subscription: Option<SubscriptionBody>,
    /// Absent: what is saved stays (the defaults for a first subscription).
    #[serde(default)]
    kinds: Option<PushKinds>,
}

fn invalid_subscription(message: &str) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, message).with_code("invalid_subscription")
}

/// Checks a subscription from the phone: an endpoint of a delivery service, and keys that
/// decode (the P-256 point and the 16-byte secret), so that a bad one fails here, not at the
/// first notification.
fn checked_subscription(
    state: &AppState,
    body: SubscriptionBody,
) -> Result<PushSubscription, ApiError> {
    if !state.remote.push.endpoint_allowed(&body.endpoint) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "endpoint is not one of the allowed delivery services",
        )
        .with_code("invalid_endpoint"));
    }
    let p256dh = body.keys.p256dh.trim().trim_end_matches('=').to_string();
    let auth = body.keys.auth.trim().trim_end_matches('=').to_string();
    let point_ok = URL_SAFE_NO_PAD
        .decode(&p256dh)
        .ok()
        .and_then(|b| p256::PublicKey::from_sec1_bytes(&b).ok())
        .is_some();
    if !point_ok {
        return Err(invalid_subscription(
            "keys.p256dh is not a P-256 public key",
        ));
    }
    if URL_SAFE_NO_PAD.decode(&auth).map(|b| b.len()).ok() != Some(16) {
        return Err(invalid_subscription("keys.auth must be 16 bytes"));
    }
    Ok(PushSubscription {
        endpoint: body.endpoint,
        p256dh,
        auth,
    })
}

/// `PUT /api/remote/push` `{ subscription, kinds }`: replaces the subscription (when given) and
/// the kinds that are on. Answers like `GET`.
pub(crate) async fn put_push(
    State(state): State<AppState>,
    Extension(device): Extension<RemoteDevice>,
    AppJson(body): AppJson<PushPut>,
) -> Result<Json<Value>, ApiError> {
    let id = device.id;
    let subscription = body
        .subscription
        .map(|s| checked_subscription(&state, s))
        .transpose()?;
    if subscription.is_some() || body.kinds.is_some() {
        let kinds = body.kinds;
        let saved = blocking(&state.service, move |s| {
            let kinds = match kinds {
                Some(kinds) => kinds,
                None => match s.store().get_device_push(id)? {
                    Some(push) => push.kinds,
                    None => return Ok(PushSaved::NoDevice),
                },
            };
            // Without a subscription, kinds alone are refused inside the same transaction.
            s.store().set_device_push(id, subscription.as_ref(), kinds)
        })
        .await?;
        match saved {
            PushSaved::Saved => {}
            PushSaved::NoDevice => {
                return Err(ApiError::new(StatusCode::NOT_FOUND, "device not found"));
            }
            PushSaved::NotSubscribed => {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "this device has no push subscription",
                )
                .with_code("not_subscribed"));
            }
        }
    }
    Ok(Json(push_body(&state, id).await?))
}

/// `DELETE /api/remote/push`: forgets the subscription and the kinds' times. 204.
pub(crate) async fn delete_push(
    State(state): State<AppState>,
    Extension(device): Extension<RemoteDevice>,
) -> Result<StatusCode, ApiError> {
    let id = device.id;
    blocking(&state.service, move |s| s.store().clear_device_push(id)).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/remote/push/test`: one notification to the calling device, and what the delivery
/// service answered: 200 `{ ok, status }`, or 502 `{ error, code: "push_failed", status, body }`
/// (`status` is `null` when there was no answer). 409 `not_subscribed` without a subscription.
pub(crate) async fn post_push_test(
    State(state): State<AppState>,
    Extension(device): Extension<RemoteDevice>,
) -> Result<Response, ApiError> {
    let id = device.id;
    let push = blocking(&state.service, move |s| s.store().get_device_push(id))
        .await?
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "device not found"))?;
    let Some(subscription) = push.subscription else {
        return Err(
            ApiError::new(StatusCode::CONFLICT, "this device has no push subscription")
                .with_code("not_subscribed"),
        );
    };
    let vapid = web_push::vapid(&state)
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let payload = web_push::test_payload(web_push::language(&state).await);
    let delivery = web_push::deliver_and_record(&state, &vapid, id, &subscription, &payload).await;
    Ok(match delivery {
        web_push::Delivery::Delivered(status) => {
            Json(json!({ "ok": true, "status": status })).into_response()
        }
        web_push::Delivery::Gone { status, body } => push_failed(Some(status), body),
        web_push::Delivery::Failed { status, body } => push_failed(status, body),
    })
}

fn push_failed(status: Option<u16>, body: String) -> Response {
    let error = match status {
        Some(status) => format!("the delivery service answered {status}"),
        None => "could not reach the delivery service".to_string(),
    };
    (
        StatusCode::BAD_GATEWAY,
        Json(json!({ "error": error, "code": "push_failed", "status": status, "body": body })),
    )
        .into_response()
}
