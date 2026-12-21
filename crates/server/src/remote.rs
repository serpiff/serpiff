//! Remote access from a phone over Tailscale (Issue #1438, docs/design.md §91): the outward
//! listener and its manager, the pairing code, and the per-device token check.
//!
//! The outward listener is a second `127.0.0.1:<port>` listener (`tailscale serve` forwards to
//! it) with its own router, [`router`]: the allowlist of `routes::remote_router()` plus
//! `POST /api/remote/pair` and the static files. A request is told apart by the port it came in
//! on, never by headers. Layers, outermost first: mark the request as remote (what
//! `GET /api/settings` reads, and the listener's cancel token), same-origin check (e1-e3),
//! `Tailscale-User-Login` present, then the device token (not for `pair`), the consent gate, the
//! Develop gate ([`require_develop`]: the routes of docs/design.md §98, only for a Develop
//! session), and the route.
//!
//! Connections outlive the accept loop (axum spawns one task per connection), so closing the
//! listener or revoking a device ends the response bodies in flight (an SSE stream) through
//! cancel tokens; the client's reconnect then meets a closed port or a 401. The chat's
//! WebSocket (§98) is closed by the same tokens with 1008 (`RemoteSocketCancel`, waited on
//! in `serve_socket`).

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use tower_http::trace::TraceLayer;

use crate::error::ApiError;
use crate::state::AppState;
use crate::{auth, consent_gate, routes, same_origin, static_files};

/// How long a pairing code lives (docs/design.md §91 「認証」).
const CODE_TTL: Duration = Duration::from_secs(10 * 60);
/// Wrong attempts after which the code is invalidated.
const MAX_WRONG_ATTEMPTS: u32 = 5;
/// No `0`/`O`/`1`/`I`: 32 letters and digits that are not mistaken for each other.
const CODE_ALPHABET: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LEN: usize = 8;
/// `last_used_at` is written at most this often per device.
const TOUCH_INTERVAL: Duration = Duration::from_secs(60);
/// How long a stopping listener may take to end (its open streams are cancelled first, so this
/// is only for a connection that does not react) before its task is aborted.
const STOP_GRACE: Duration = Duration::from_secs(2);
/// The header Tailscale adds to a request it serves for a tailnet user (not to a funnel one).
const TAILSCALE_USER_HEADER: &str = "tailscale-user-login";
/// The one route that needs no token.
const PAIR_PATH: &str = "/api/remote/pair";

/// Marks a request as served by the outward listener, and carries the listener's cancel token
/// (a request extension).
#[derive(Debug, Clone)]
pub(crate) struct RemoteListener(CancellationToken);

/// The token of the paired device that made the request, cancelled when it is revoked: put in the
/// request's extensions by [`require_device_token`].
#[derive(Debug, Clone)]
pub(crate) struct DeviceCancel(CancellationToken);

/// What ends an open outward chat WebSocket (docs/design.md §98 「チャットの WebSocket の検査」): the
/// device revoked, the listener closed. Made by
/// [`require_develop`] for the routes it guards; `serve_socket` waits on it.
#[derive(Debug, Clone)]
pub(crate) struct RemoteSocketCancel {
    device: CancellationToken,
    listener: CancellationToken,
}

impl RemoteSocketCancel {
    /// Whether either has been cancelled already.
    pub(crate) fn is_cancelled(&self) -> bool {
        self.device.is_cancelled() || self.listener.is_cancelled()
    }

    /// Resolves when either is cancelled.
    pub(crate) async fn cancelled(&self) {
        tokio::select! {
            _ = self.device.cancelled() => {}
            _ = self.listener.cancelled() => {}
        }
    }
}

/// A code just issued.
pub(crate) struct IssuedCode {
    pub code: String,
    /// RFC 3339.
    pub expires_at: String,
}

/// The last pairing code and what became of it (docs/design.md §91「ペアリングのコードの状態」).
struct Pairing {
    code: String,
    /// Tells this code from a later one, so that a slow `pair` cannot touch a newer code.
    serial: u64,
    state: CodeState,
}

enum CodeState {
    /// Can be used until `expires`; `wrong` attempts so far.
    Active { expires: Instant, wrong: u32 },
    /// The right code was received and the device is being saved. The code is used up.
    Saving,
    /// A device was paired with it. Kept until the next code is issued or dropped.
    Used { id: i64, name: String },
}

/// What `GET /api/remote/pairing-code` answers.
pub(crate) enum CodeStatus {
    None,
    Active {
        code: String,
    },
    /// `device` is `None` while the device is being saved.
    Used {
        code: String,
        device: Option<(i64, String)>,
    },
}

struct Running {
    port: u16,
    addr: SocketAddr,
    cancel: CancellationToken,
    handle: JoinHandle<()>,
}

/// What the settings dialog shows of the listener.
pub(crate) struct Status {
    pub listening: bool,
    pub error: Option<String>,
}

/// The state of the remote access: the pairing code, the listener and when each device was last
/// stamped. One per process (`AppState::remote`), memory only.
#[derive(Default)]
pub struct RemoteHub {
    pairing: Mutex<Option<Pairing>>,
    next_serial: std::sync::atomic::AtomicU64,
    running: Mutex<Option<Running>>,
    error: Mutex<Option<String>>,
    /// Serializes the changes of the settings and of the listener (a PUT racing the startup).
    apply_lock: tokio::sync::Mutex<()>,
    touched: Mutex<HashMap<i64, Instant>>,
    /// Per paired device, cancelled when it is revoked: ends its open streams.
    devices: Mutex<HashMap<i64, CancellationToken>>,
    /// Lower-case host name of the saved Tailscale URL, for the `Host` check (e1).
    url_host: Mutex<Option<String>>,
    /// Web Push to the paired phones (docs/design.md §97).
    pub push: crate::web_push::PushHub,
}

impl RemoteHub {
    /// A one-time code, replacing any earlier one.
    pub(crate) fn issue_code(&self) -> IssuedCode {
        let mut bytes = [0u8; CODE_LEN];
        getrandom::fill(&mut bytes).expect("OS randomness source is required for a pairing code");
        // 256 is a multiple of 32: no modulo bias.
        let code: String = bytes
            .iter()
            .map(|b| CODE_ALPHABET[(*b & 31) as usize] as char)
            .collect();
        *self.pairing.lock().unwrap_or_else(|e| e.into_inner()) = Some(Pairing {
            code: code.clone(),
            serial: self
                .next_serial
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            state: CodeState::Active {
                expires: Instant::now() + CODE_TTL,
                wrong: 0,
            },
        });
        let expires_at = jiff::Timestamp::now()
            .checked_add(jiff::SignedDuration::from_secs(CODE_TTL.as_secs() as i64))
            .map(|t| t.to_string())
            .unwrap_or_default();
        IssuedCode { code, expires_at }
    }

    /// Drops the last code and its result, if any: it can no longer be redeemed and reads as
    /// `none`.
    pub(crate) fn drop_code(&self) {
        *self.pairing.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    /// The last code and its result. A code that is still `Active` after its time reads as `none`
    /// (and is dropped); a saving or used one stays until the next code is issued or dropped.
    pub(crate) fn code_status(&self) -> CodeStatus {
        let mut guard = self.pairing.lock().unwrap_or_else(|e| e.into_inner());
        let Some(pairing) = guard.as_ref() else {
            return CodeStatus::None;
        };
        match &pairing.state {
            CodeState::Active { expires, .. } if Instant::now() >= *expires => {
                *guard = None;
                CodeStatus::None
            }
            CodeState::Active { .. } => CodeStatus::Active {
                code: pairing.code.clone(),
            },
            CodeState::Saving => CodeStatus::Used {
                code: pairing.code.clone(),
                device: None,
            },
            CodeState::Used { id, name } => CodeStatus::Used {
                code: pairing.code.clone(),
                device: Some((*id, name.clone())),
            },
        }
    }

    /// Uses the code up when it is right and returns its serial (for [`Self::finish_pairing`] /
    /// [`Self::fail_pairing`]); the code is then `Saving`. A wrong one counts; the fifth in a row
    /// invalidates the code. Spaces, dashes and case are ignored in what the user typed.
    pub(crate) fn redeem_code(&self, given: &str) -> Option<u64> {
        let given: String = given
            .chars()
            .filter(|c| !c.is_whitespace() && *c != '-')
            .map(|c| c.to_ascii_uppercase())
            .collect();
        let mut guard = self.pairing.lock().unwrap_or_else(|e| e.into_inner());
        let pairing = guard.as_mut()?;
        // A saving or used code cannot be redeemed again.
        let CodeState::Active { expires, wrong } = &mut pairing.state else {
            return None;
        };
        if Instant::now() >= *expires {
            *guard = None;
            return None;
        }
        if constant_time_eq(given.as_bytes(), pairing.code.as_bytes()) {
            pairing.state = CodeState::Saving;
            return Some(pairing.serial);
        }
        *wrong += 1;
        if *wrong >= MAX_WRONG_ATTEMPTS {
            *guard = None;
        }
        None
    }

    /// The device was saved: the code (still the one that was `Saving` under `serial`) becomes
    /// `Used`. Does nothing when the code was dropped or replaced meanwhile.
    pub(crate) fn finish_pairing(&self, serial: u64, id: i64, name: String) {
        let mut guard = self.pairing.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(p) = guard.as_mut()
            && p.serial == serial
            && matches!(p.state, CodeState::Saving)
        {
            p.state = CodeState::Used { id, name };
        }
    }

    /// Saving the device failed: the code (still the one that was `Saving` under `serial`) is
    /// dropped, so that it reads as `none`. Does nothing when it was dropped or replaced meanwhile.
    pub(crate) fn fail_pairing(&self, serial: u64) {
        let mut guard = self.pairing.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .as_ref()
            .is_some_and(|p| p.serial == serial && matches!(p.state, CodeState::Saving))
        {
            *guard = None;
        }
    }

    /// Whether a code of any state (active, saving or used) is remembered (tests).
    #[cfg(test)]
    fn has_code(&self) -> bool {
        self.pairing.lock().unwrap().is_some()
    }

    #[cfg(test)]
    fn expire_code(&self) {
        if let Some(Pairing {
            state: CodeState::Active { expires, .. },
            ..
        }) = self.pairing.lock().unwrap().as_mut()
        {
            *expires = Instant::now();
        }
    }

    /// Ends what a revoked device has open (its streams) and forgets it.
    pub(crate) fn revoke_device(&self, id: i64) {
        self.touched
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
        if let Some(token) = self
            .devices
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id)
        {
            token.cancel();
        }
    }

    /// The token cancelled when device `id` is revoked.
    fn device_token(&self, id: i64) -> CancellationToken {
        self.devices
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(id)
            .or_default()
            .clone()
    }

    /// The host name of the saved Tailscale URL (lower case), if one is saved.
    pub(crate) fn url_host(&self) -> Option<String> {
        self.url_host
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Whether the last-used stamp of `id` is due (and counts it as done).
    fn touch_due(&self, id: i64) -> bool {
        let mut touched = self.touched.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        match touched.get(&id) {
            Some(at) if now.duration_since(*at) < TOUCH_INTERVAL => false,
            _ => {
                touched.insert(id, now);
                true
            }
        }
    }

    /// The listener's state. A listener whose task ended on its own (not stopped by us) is not
    /// listening: that is reported as the error, and the next [`RemoteHub::apply`] starts it again.
    pub(crate) fn status(&self) -> Status {
        let mut running = self.running.lock().unwrap_or_else(|e| e.into_inner());
        if running.as_ref().is_some_and(|r| r.handle.is_finished()) {
            let dead = running.take().expect("checked");
            if !dead.cancel.is_cancelled() {
                *self.error.lock().unwrap_or_else(|e| e.into_inner()) = Some(format!(
                    "the listener on port {} stopped unexpectedly",
                    dead.port
                ));
            }
        }
        Status {
            listening: running.is_some(),
            error: self.error.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        }
    }

    /// The address the outward listener is bound to, if it is up.
    pub fn local_addr(&self) -> Option<SocketAddr> {
        self.running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|r| r.addr)
    }

    /// Brings the listener in line with the stored settings: starts it when enabled, stops it
    /// when disabled, moves it when the port changed, leaves it when it is up and nothing
    /// changed (a listener whose task has ended is started again). A bind that fails is logged
    /// and kept in [`Status::error`]; the main listener is never touched (docs/design.md §91
    /// 「外向けの listener」).
    pub async fn apply(&self, state: &AppState) {
        let _serial = self.apply_lock.lock().await;
        self.apply_locked(state).await;
    }

    /// Changes the stored settings with `change` (read, change and write under the same lock, so
    /// two PUTs do not lose each other's fields), then [`RemoteHub::apply`]s them.
    pub(crate) async fn update(
        &self,
        state: &AppState,
        change: impl FnOnce(&mut serpiff_core::store::RemoteSettings) + Send + 'static,
    ) -> Result<(), ApiError> {
        let _serial = self.apply_lock.lock().await;
        crate::blocking(&state.service, move |s| {
            let mut settings = s.store().remote_settings()?;
            change(&mut settings);
            s.store().set_remote_settings(&settings)?;
            Ok(())
        })
        .await?;
        self.apply_locked(state).await;
        Ok(())
    }

    async fn apply_locked(&self, state: &AppState) {
        let settings =
            match crate::blocking_core(&state.service, |s| s.store().remote_settings()).await {
                Ok(settings) => settings,
                Err(e) => {
                    tracing::warn!(error = %e, "could not read the remote access settings");
                    return;
                }
            };
        *self.url_host.lock().unwrap_or_else(|e| e.into_inner()) =
            settings.url.as_deref().and_then(url_host_of);
        // Reads `status` for its side effect: a task that ended on its own is dropped here.
        let _ = self.status();
        let current = self
            .running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|r| r.port);
        if settings.enabled && current == Some(settings.port) {
            return;
        }
        // Stop what runs (disabled, or another port).
        let old = self
            .running
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(old) = old {
            old.cancel.cancel();
            let mut handle = old.handle;
            if tokio::time::timeout(STOP_GRACE, &mut handle).await.is_err() {
                handle.abort();
            }
            tracing::info!(port = old.port, "remote access listener stopped");
        }
        *self.error.lock().unwrap_or_else(|e| e.into_inner()) = None;
        if !settings.enabled {
            // A code issued for the listener that is gone must not wait for the next one.
            self.drop_code();
            return;
        }
        let addr = SocketAddr::from(([127, 0, 0, 1], settings.port));
        let listener = match tokio::net::TcpListener::bind(addr).await {
            Ok(listener) => listener,
            Err(e) => {
                tracing::error!(%addr, error = %e, "could not start the remote access listener");
                *self.error.lock().unwrap_or_else(|e| e.into_inner()) =
                    Some(format!("could not listen on port {}: {e}", settings.port));
                return;
            }
        };
        let bound = listener.local_addr().unwrap_or(addr);
        let cancel = state.shutdown.child_token();
        let served = router_with(state.clone(), cancel.clone());
        let handle = tokio::spawn({
            let cancel = cancel.clone();
            async move {
                if let Err(e) = axum::serve(listener, served)
                    .with_graceful_shutdown(cancel.cancelled_owned())
                    .await
                {
                    tracing::error!(error = %e, "remote access listener failed");
                }
            }
        });
        tracing::info!(addr = %bound, "remote access listener started");
        *self.running.lock().unwrap_or_else(|e| e.into_inner()) = Some(Running {
            port: settings.port,
            addr: bound,
            cancel,
            handle,
        });
    }
}

/// The lower-case host name of an `https://host[:port][/...]` URL.
pub(crate) fn url_host_of(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let name = match authority.rsplit_once(':') {
        Some((name, port)) if port.bytes().all(|b| b.is_ascii_digit()) => name,
        _ => authority,
    };
    (!name.is_empty()).then(|| name.to_ascii_lowercase())
}

/// Whether `url` can be the saved Tailscale URL: `https://` with a `*.ts.net` host name, no user
/// info (docs/design.md §91, e1 compares the `Host` with it).
pub(crate) fn is_valid_remote_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    !authority.contains('@')
        && url_host_of(url).is_some_and(|host| same_origin::is_tailnet_host(&host))
}

/// Whether `url` (already trimmed of a trailing `/`) may be saved as the Tailscale URL: no space,
/// `?` or `#`, and [`is_valid_remote_url`]. `PUT /api/remote/settings` and the URL that `POST
/// /api/remote/tailscale/serve` fills in share it.
pub(crate) fn is_saveable_remote_url(url: &str) -> bool {
    !url.contains([' ', '?', '#']) && is_valid_remote_url(url)
}

/// A 32-byte random token, lowercase hex.
pub(crate) fn new_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("OS randomness source is required for a device token");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The lowercase hex SHA-256 of a token: what the database keeps.
pub(crate) fn hash_token(token: &str) -> String {
    Sha256::digest(token.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Equality that does not stop at the first differing byte.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// The outward listener's router with a listener token that is never cancelled (tests).
pub fn router(state: AppState) -> Router {
    router_with(state, CancellationToken::new())
}

/// The outward listener's router (docs/design.md §91): see the module doc for the layers.
/// `cancel` is the listener's token: cancelled when the listener closes, it ends the open
/// responses (SSE).
///
/// As in `crate::router`, the layers go on before `.fallback(...)` (static files are not
/// checked), and `method_not_allowed_fallback` is set before them so a wrong method is wrapped
/// too. Here a wrong method on an allowed path is `remote_forbidden` (it is not in the
/// allowlist), after the checks, so an unauthenticated one is a 401. `POST /api/remote/pair` is
/// in the same table; only [`require_device_token`] knows it needs no token, so a wrong method
/// on it is treated like any other.
fn router_with(state: AppState, cancel: CancellationToken) -> Router {
    routes::remote_router()
        .route(PAIR_PATH, post(routes::remote::pair))
        .method_not_allowed_fallback(routes::remote::forbidden)
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            require_develop,
        ))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            consent_gate::require_consent,
        ))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            require_device_token,
        ))
        .layer(axum::middleware::from_fn(require_tailscale_user))
        .layer(axum::middleware::from_fn_with_state(
            std::sync::Arc::clone(&state.remote),
            same_origin::require_remote_same_origin,
        ))
        .layer(axum::middleware::from_fn(move |request, next| {
            mark_remote(cancel.clone(), request, next)
        }))
        .fallback(static_files::fallback)
        .with_state(state)
        .layer(
            TraceLayer::new_for_http().make_span_with(|request: &axum::http::Request<_>| {
                tracing::info_span!(
                    "remote_request",
                    method = %request.method(),
                    path = %request.uri().path(),
                )
            }),
        )
}

async fn mark_remote(cancel: CancellationToken, mut request: Request, next: Next) -> Response {
    request.extensions_mut().insert(RemoteListener(cancel));
    next.run(request).await
}

/// 403 for a request without `Tailscale-User-Login`: `tailscale serve` adds it for a tailnet
/// user, and a funnel (public internet) request has none (docs/design.md §91 「認証」). 403, not
/// 401: the caller may hold a good token, what is wrong is where the request came from. The
/// header can be forged, so this is only a second fence, never the authentication.
async fn require_tailscale_user(request: Request, next: Next) -> Response {
    let present = request
        .headers()
        .get(TAILSCALE_USER_HEADER)
        .is_some_and(|v| !v.as_bytes().is_empty());
    if present {
        next.run(request).await
    } else {
        ApiError::new(
            StatusCode::FORBIDDEN,
            "the request did not come through Tailscale",
        )
        .into_response()
    }
}

/// The routes of docs/design.md §98 「外向けに足す API」, as (method, path) registered in
/// `routes::remote_router()` (the path is what `MatchedPath` says; a wrong method on one of
/// them is `remote_forbidden` like on any other route, so the method is part of the key):
/// served for a Develop session only.
#[doc(hidden)]
pub const DEVELOP_ROUTES: &[(&str, &str)] = &[
    ("GET", "/api/develop/status"),
    ("GET", "/api/sessions/{id}/claude"),
    ("GET", "/api/sessions/{id}/claude/sessions"),
    ("POST", "/api/sessions/{id}/worktree-changes"),
    (
        "GET",
        "/api/sessions/{id}/worktree-changes/{base}/{tree}/files",
    ),
    (
        "GET",
        "/api/sessions/{id}/worktree-changes/{base}/{tree}/tree-files",
    ),
    (
        "GET",
        "/api/sessions/{id}/worktree-changes/{base}/{tree}/diff/{*path}",
    ),
    (
        "GET",
        "/api/sessions/{id}/worktree-changes/{base}/{tree}/rendered/{*path}",
    ),
    (
        "GET",
        "/api/sessions/{id}/worktree-changes/{base}/{tree}/blob/{side}/{*path}",
    ),
    (
        "GET",
        "/api/sessions/{id}/worktree-changes/{base}/{tree}/diffs",
    ),
];

/// The gate of the Develop routes ([`DEVELOP_ROUTES`], docs/design.md §98), after the device
/// token: 403 `remote_forbidden` for a session that is not a Develop one (a session that does
/// not exist goes on to the route's own 404). For the chat's WebSocket it also puts the
/// [`RemoteSocketCancel`] in the request. Other routes pass untouched.
async fn require_develop(
    State(state): State<AppState>,
    params: Result<
        axum::extract::Path<HashMap<String, String>>,
        axum::extract::rejection::PathRejection,
    >,
    mut request: Request,
    next: Next,
) -> Response {
    // A GET route answers HEAD too.
    let method = match request.method() {
        &axum::http::Method::HEAD => "GET",
        other => other.as_str(),
    };
    let matched = request
        .extensions()
        .get::<axum::extract::MatchedPath>()
        .map(|m| m.as_str().to_string());
    let guarded = matched
        .as_deref()
        .is_some_and(|m| DEVELOP_ROUTES.contains(&(method, m)));
    if !guarded {
        return next.run(request).await;
    }
    // `/api/sessions/{id}/...`: the id as the handlers' `AppPath<i64>` reads it (percent-decoded).
    // One that cannot be read is refused: the check is not skipped for it.
    if matched
        .as_deref()
        .is_some_and(|m| m.starts_with("/api/sessions/{id}"))
    {
        let id = params
            .as_ref()
            .ok()
            .and_then(|p| p.0.get("id"))
            .and_then(|id| id.parse::<i64>().ok());
        let Some(id) = id else {
            return routes::remote::forbidden().await.into_response();
        };
        let record = crate::blocking_core(&state.service, move |s| {
            s.store().get_session(serpiff_core::store::SessionId(id))
        })
        .await;
        match record {
            Ok(Some(record)) if !record.develop => {
                return routes::remote::forbidden().await.into_response();
            }
            Ok(_) => {}
            Err(e) => return ApiError::from(e).into_response(),
        }
    }
    if let (Some(listener), Some(device)) = (
        request.extensions().get::<RemoteListener>().cloned(),
        request.extensions().get::<DeviceCancel>().cloned(),
    ) {
        request.extensions_mut().insert(RemoteSocketCancel {
            device: device.0,
            listener: listener.0,
        });
    }
    next.run(request).await
}

async fn find_device(
    state: &AppState,
    hash: String,
) -> serpiff_core::Result<Option<serpiff_core::store::RemoteDevice>> {
    crate::blocking_core(&state.service, move |s| s.store().find_remote_device(&hash)).await
}

/// 401 unless the request carries a token of a paired device (header or `?token=`, as in §17);
/// `POST /api/remote/pair` passes without one. The last-used time is written at most once a
/// minute per device. The body of the response ends when the listener closes or the device is
/// revoked (see the module doc).
async fn require_device_token(
    State(state): State<AppState>,
    mut request: Request,
    next: Next,
) -> Response {
    let listener = request.extensions().get::<RemoteListener>().cloned();
    if request.method() == axum::http::Method::POST && request.uri().path() == PAIR_PATH {
        return next.run(request).await;
    }
    let unauthorized = || ApiError::new(StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    let Some(token) = auth::request_token(&request) else {
        return unauthorized();
    };
    let hash = hash_token(&token);
    let device = match find_device(&state, hash.clone()).await {
        Ok(Some(device)) => device,
        Ok(None) => return unauthorized(),
        Err(e) => return ApiError::from(e).into_response(),
    };
    if state.remote.touch_due(device.id) {
        let id = device.id;
        if let Err(e) =
            crate::blocking_core(&state.service, move |s| s.store().touch_remote_device(id)).await
        {
            tracing::warn!(error = %e, "could not stamp the remote device as used");
        }
    }
    let device_token = state.remote.device_token(device.id);
    request
        .extensions_mut()
        .insert(DeviceCancel(device_token.clone()));
    // A revoke between the lookup above and taking the token would have found no token to cancel
    // (and `device_token` just made a live one): look the device up again, now that a revoke
    // from here on cancels the token we hold.
    match find_device(&state, hash).await {
        // The handlers that act on the device itself (docs/design.md §97 「API」) read it from here.
        Ok(Some(device)) => {
            request.extensions_mut().insert(device);
        }
        Ok(None) => {
            state.remote.revoke_device(device.id);
            return unauthorized();
        }
        Err(e) => return ApiError::from(e).into_response(),
    }
    let response = next.run(request).await;
    // Only a stream is held open and must end with the listener or the device (an SSE response);
    // every other response is finite and keeps its `Content-Length`.
    let is_stream = response
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
        .is_some_and(|v| v.as_bytes().starts_with(b"text/event-stream"));
    if !is_stream {
        return response;
    }
    // Ends on whichever comes first: the device revoked, the listener closed.
    let (parts, body) = response.into_parts();
    let ended = async move {
        match listener {
            Some(RemoteListener(listener)) => {
                tokio::select! {
                    _ = device_token.cancelled() => {}
                    _ = listener.cancelled() => {}
                }
            }
            None => device_token.cancelled().await,
        }
    };
    Response::from_parts(
        parts,
        Body::from_stream(body.into_data_stream().take_until(ended)),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_is_eight_unambiguous_characters() {
        let hub = RemoteHub::default();
        for _ in 0..50 {
            let issued = hub.issue_code();
            assert_eq!(issued.code.len(), CODE_LEN);
            assert!(
                issued
                    .code
                    .bytes()
                    .all(|b| CODE_ALPHABET.contains(&b) && !b"01OI".contains(&b))
            );
        }
    }

    #[test]
    fn an_expired_code_does_not_work_and_is_dropped() {
        let hub = RemoteHub::default();
        let code = hub.issue_code().code;
        hub.expire_code();
        assert!(hub.redeem_code(&code).is_none());
        assert!(!hub.has_code());
    }

    #[test]
    fn a_right_code_is_used_up() {
        let hub = RemoteHub::default();
        let code = hub.issue_code().code;
        assert!(hub.redeem_code(&code).is_some());
        assert!(hub.redeem_code(&code).is_none());
    }

    #[test]
    fn code_status_follows_the_code() {
        let hub = RemoteHub::default();
        assert!(matches!(hub.code_status(), CodeStatus::None));
        let code = hub.issue_code().code;
        assert!(matches!(hub.code_status(), CodeStatus::Active { code: c } if c == code));
        let serial = hub.redeem_code(&code).unwrap();
        assert!(matches!(
            hub.code_status(),
            CodeStatus::Used { device: None, .. }
        ));
        hub.finish_pairing(serial, 7, "iPhone".into());
        assert!(matches!(
            hub.code_status(),
            CodeStatus::Used { code: c, device: Some((7, n)) } if c == code && n == "iPhone"
        ));
        // Used up for good, and a drop or a new code clears the result.
        assert!(hub.redeem_code(&code).is_none());
        hub.drop_code();
        assert!(matches!(hub.code_status(), CodeStatus::None));
        let first = hub.issue_code().code;
        hub.redeem_code(&first).unwrap();
        let second = hub.issue_code().code;
        assert!(matches!(hub.code_status(), CodeStatus::Active { code: c } if c == second));
    }

    #[test]
    fn an_expired_active_code_reads_as_none_but_a_used_one_stays() {
        let hub = RemoteHub::default();
        hub.issue_code();
        hub.expire_code();
        assert!(matches!(hub.code_status(), CodeStatus::None));
        let code = hub.issue_code().code;
        let serial = hub.redeem_code(&code).unwrap();
        hub.finish_pairing(serial, 1, "x".into());
        hub.expire_code();
        assert!(matches!(hub.code_status(), CodeStatus::Used { .. }));
    }

    #[test]
    fn a_failed_save_reads_as_none() {
        let hub = RemoteHub::default();
        let code = hub.issue_code().code;
        let serial = hub.redeem_code(&code).unwrap();
        hub.fail_pairing(serial);
        assert!(matches!(hub.code_status(), CodeStatus::None));
    }

    #[test]
    fn a_slow_save_does_not_touch_a_newer_code() {
        let hub = RemoteHub::default();
        let code = hub.issue_code().code;
        let serial = hub.redeem_code(&code).unwrap();
        // A new code is issued while the first device is still being saved.
        let newer = hub.issue_code().code;
        hub.finish_pairing(serial, 1, "x".into());
        assert!(matches!(hub.code_status(), CodeStatus::Active { code: c } if c == newer));
        hub.fail_pairing(serial);
        assert!(matches!(hub.code_status(), CodeStatus::Active { .. }));
        // Dropped while saving: neither call brings anything back.
        let code = hub.issue_code().code;
        let serial = hub.redeem_code(&code).unwrap();
        hub.drop_code();
        hub.finish_pairing(serial, 2, "y".into());
        assert!(matches!(hub.code_status(), CodeStatus::None));
    }

    #[test]
    fn five_wrong_attempts_drop_the_code() {
        let hub = RemoteHub::default();
        let code = hub.issue_code().code;
        for _ in 0..4 {
            assert!(hub.redeem_code("AAAAAAAA").is_none());
            assert!(hub.has_code());
        }
        assert!(hub.redeem_code("AAAAAAAA").is_none());
        assert!(!hub.has_code());
        assert!(matches!(hub.code_status(), CodeStatus::None));
        assert!(hub.redeem_code(&code).is_none());
    }

    #[test]
    fn no_code_issued_means_none_works() {
        assert!(RemoteHub::default().redeem_code("AAAAAAAA").is_none());
    }

    #[test]
    fn tokens_are_64_hex_and_hash_stably() {
        let t = new_token();
        assert_eq!(t.len(), 64);
        assert_ne!(t, new_token());
        assert_eq!(
            hash_token("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn constant_time_eq_compares_whole_values() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
    }
}
