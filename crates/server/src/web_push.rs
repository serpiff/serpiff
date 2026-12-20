//! Web Push to the paired phones (Issue #1441, docs/design.md §97): the VAPID key, the
//! allowlist of delivery services, the payload, and the delivery itself (RFC 8291 `aes128gcm`
//! encryption through `web-push-native`, the RFC 8292 JWT signed here, the request sent with
//! reqwest). What is told, and to whom, is decided by [`crate::bot_github`], which rides the
//! patrol of §45 and hands each tick's events to [`send_batch`].

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use p256::ecdsa::signature::Signer as _;
use p256::ecdsa::{Signature, SigningKey};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde::Serialize;
use serpiff_core::store::{GithubEventKind, NewGithubEvent, PushSubscription};
use serpiff_i18n::{Lang, Message};

use crate::blocking_core;
use crate::state::AppState;

/// The `settings` key of the VAPID private key (base64url of the 32-byte scalar). Created the
/// first time it is needed and never replaced: a new key would void every subscription.
pub const VAPID_SETTING: &str = "vapid_private_key";
/// The JWT's `sub` (docs/design.md §97 「VAPID の鍵」).
const VAPID_SUBJECT: &str = "https://serpiff.com";
/// How long the delivery service keeps a message for a phone that is off.
const TTL_SECS: u32 = 86_400;
/// The JWT's life (RFC 8292 allows up to 24 hours).
const JWT_LIFETIME_SECS: i64 = 12 * 3600;
const SEND_TIMEOUT: Duration = Duration::from_secs(10);
/// How many characters of the body are sent (the payload must fit 4KB).
pub const BODY_CHARS: usize = 120;
/// How many notifications one device gets from one tick (the fifth sums up the rest).
pub const PER_TICK: usize = 5;
/// How much of the delivery service's answer is kept in an error.
const ERROR_BODY_CHARS: usize = 200;

/// The state of the push sending that lives in memory: the HTTP client, the loaded VAPID key and
/// the switch the tests use to send to a local server.
#[derive(Default)]
pub struct PushHub {
    allow_any_endpoint: AtomicBool,
    client: OnceLock<reqwest::Client>,
    vapid: OnceLock<Arc<Vapid>>,
}

impl PushHub {
    /// Lets any endpoint through the allowlist, for the tests that send to a local server. It is
    /// not in a production build at all (`test-util` feature), and no setting, environment
    /// variable or route does it (docs/design.md §97 「送り先の制限」).
    #[doc(hidden)]
    #[cfg(any(test, feature = "test-util"))]
    pub fn allow_any_endpoint_for_test(&self) {
        self.allow_any_endpoint.store(true, Ordering::SeqCst);
    }

    /// Whether `endpoint` may be sent to.
    pub(crate) fn endpoint_allowed(&self, endpoint: &str) -> bool {
        self.allow_any_endpoint.load(Ordering::SeqCst) || is_allowed_endpoint(endpoint)
    }

    /// The HTTP client: no redirect is followed (the allowlist is checked on the endpoint only)
    /// and a request times out. When it cannot be built nothing is sent: there is no fallback to
    /// a client without those.
    fn client(&self) -> Result<&reqwest::Client, String> {
        if let Some(client) = self.client.get() {
            return Ok(client);
        }
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(SEND_TIMEOUT)
            .build()
            .map_err(|e| format!("could not build the HTTP client: {e}"))?;
        Ok(self.client.get_or_init(|| client))
    }
}

/// Whether `endpoint` is one of the delivery services (docs/design.md §97 「送り先の制限」):
/// `https://`, no port, no user info, and the host is `web.push.apple.com`, `fcm.googleapis.com`,
/// `*.push.services.mozilla.com` or `*.notify.windows.com`.
pub fn is_allowed_endpoint(endpoint: &str) -> bool {
    if endpoint.len() > 2048 || endpoint.chars().any(|c| c.is_control() || c == '\\') {
        return false;
    }
    let Some(rest) = endpoint.strip_prefix("https://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    // A port (`:`) or user info (`@`) in the text, even `:443`, which a parser would drop.
    if authority.is_empty() || authority.contains(['@', ':']) {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(endpoint) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    if !host.eq_ignore_ascii_case(authority)
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    let host = host.to_ascii_lowercase();
    host == "web.push.apple.com"
        || host == "fcm.googleapis.com"
        || host
            .strip_suffix(".push.services.mozilla.com")
            .is_some_and(|l| !l.is_empty())
        || host
            .strip_suffix(".notify.windows.com")
            .is_some_and(|l| !l.is_empty())
}

/// The VAPID key pair.
pub struct Vapid {
    signing: SigningKey,
    /// base64url of the uncompressed point: what `applicationServerKey` takes and the `k` of the
    /// `Authorization` header.
    pub public_key: String,
}

impl Vapid {
    fn from_secret_b64(secret: &str) -> Result<Vapid, String> {
        let bytes = URL_SAFE_NO_PAD
            .decode(secret.trim())
            .map_err(|e| format!("the stored VAPID key is not base64url: {e}"))?;
        let signing = SigningKey::from_slice(&bytes)
            .map_err(|e| format!("the stored VAPID key is not a P-256 key: {e}"))?;
        let point = signing.verifying_key().to_encoded_point(false);
        Ok(Vapid {
            public_key: URL_SAFE_NO_PAD.encode(point.as_bytes()),
            signing,
        })
    }

    /// The `Authorization` header value for a request to `endpoint`.
    fn authorization(&self, endpoint: &str, now_unix: i64) -> Result<String, String> {
        let origin = reqwest::Url::parse(endpoint)
            .map_err(|e| format!("bad endpoint: {e}"))?
            .origin()
            .ascii_serialization();
        let header = URL_SAFE_NO_PAD.encode(r#"{"typ":"JWT","alg":"ES256"}"#);
        let claims = URL_SAFE_NO_PAD.encode(
            serde_json::json!({
                "aud": origin,
                "exp": now_unix + JWT_LIFETIME_SECS,
                "sub": VAPID_SUBJECT,
            })
            .to_string(),
        );
        let message = format!("{header}.{claims}");
        // ES256: SHA-256, the signature as the 64 bytes r || s.
        let signature: Signature = self.signing.sign(message.as_bytes());
        Ok(format!(
            "vapid t={message}.{}, k={}",
            URL_SAFE_NO_PAD.encode(signature.to_bytes()),
            self.public_key
        ))
    }
}

/// The VAPID key, made and stored the first time (docs/design.md §97 「VAPID の鍵」).
pub async fn vapid(state: &AppState) -> Result<Arc<Vapid>, String> {
    let hub = &state.remote.push;
    if let Some(v) = hub.vapid.get() {
        return Ok(Arc::clone(v));
    }
    let stored = blocking_core(&state.service, |s| {
        let fresh = new_secret_b64();
        s.store().ensure_setting(VAPID_SETTING, &fresh)
    })
    .await
    .map_err(|e| format!("could not read the VAPID key: {e}"))?;
    let vapid = Arc::new(Vapid::from_secret_b64(&stored)?);
    Ok(Arc::clone(hub.vapid.get_or_init(|| vapid)))
}

/// A fresh P-256 private key, base64url.
fn new_secret_b64() -> String {
    loop {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).expect("OS randomness source is required for the VAPID key");
        // Almost always valid; a scalar of zero or above the group order is drawn again.
        if p256::SecretKey::from_slice(&bytes).is_ok() {
            return URL_SAFE_NO_PAD.encode(bytes);
        }
    }
}

/// The JSON a service worker's `push` event reads (docs/design.md §97 「中身」).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Payload {
    pub title: String,
    pub body: String,
    pub url: String,
    pub tag: String,
}

/// Collapses whitespace (a line break included) into single spaces.
fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Cuts to [`BODY_CHARS`] characters (the last one `…` when cut).
fn clip_body(text: &str) -> String {
    clip_body_to(text, BODY_CHARS)
}

fn clip_body_to(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut cut: String = text.chars().take(max.saturating_sub(1)).collect();
    cut.push('…');
    cut
}

/// The test notification of `POST /api/remote/push/test`.
pub fn test_payload(lang: Lang) -> Payload {
    Payload {
        title: Message::PushTestTitle.text(lang).to_string(),
        body: Message::PushTestBody.text(lang).to_string(),
        url: "/".to_string(),
        tag: "serpiff-test".to_string(),
    }
}

/// The notification for the event that wakes the phone: the wording of docs/design.md §97 「中身」.
/// `session` is the smallest id of the pull request's sessions, if it has one.
pub fn event_payload(event: &NewGithubEvent, lang: Lang, session: Option<i64>) -> Payload {
    let reference = format!("{}#{}", event.repo, event.number);
    let params = [("ref", reference.as_str())];
    let title_of = |m: Message| m.format(lang, &params);
    let author = || -> String {
        match event.author.as_deref() {
            Some(name) if event.author_is_bot => format!("{name} (bot)"),
            Some(name) => name.to_string(),
            None => Message::PushCommentSomeone.text(lang).to_string(),
        }
    };
    let (title, body) = match event.kind {
        GithubEventKind::ReviewRequested => {
            // The title is cut to leave room for the author, who is never cut off.
            let title = flat(&event.title);
            let body = match event.author.as_deref() {
                Some(from) => {
                    let from = Message::PushReviewRequestedFrom.format(lang, &[("author", from)]);
                    let room = BODY_CHARS.saturating_sub(from.chars().count() + 1).max(1);
                    format!("{}\n{from}", clip_body_to(&title, room))
                }
                None => title,
            };
            (title_of(Message::PushReviewRequested), body)
        }
        GithubEventKind::CiFailed => (title_of(Message::PushCiFailed), flat(&event.title)),
        GithubEventKind::CiPassed => (title_of(Message::PushCiPassed), flat(&event.title)),
        GithubEventKind::Comment | GithubEventKind::ReviewComment | GithubEventKind::Review => {
            let title = match (event.kind, event.state.as_deref()) {
                (GithubEventKind::Review, Some("APPROVED")) => {
                    title_of(Message::PushCommentApproved)
                }
                (GithubEventKind::Review, Some("CHANGES_REQUESTED")) => {
                    title_of(Message::PushCommentChangesRequested)
                }
                (GithubEventKind::Review, _) => title_of(Message::PushCommentReview),
                _ => title_of(Message::PushComment),
            };
            // An Approve or a change request without text says the pull request's title instead.
            let body = if event.body.trim().is_empty() {
                flat(&event.title)
            } else {
                format!("{}: {}", author(), flat(&event.body))
            };
            (title, body)
        }
    };
    let pr_url = format!("https://github.com/{}/pull/{}", event.repo, event.number);
    Payload {
        title,
        body: clip_body(&body),
        url: match session {
            Some(id) => format!("/?session={id}"),
            None => format!("/?pr={}", utf8_percent_encode(&pr_url, NON_ALPHANUMERIC)),
        },
        tag: event.key.clone(),
    }
}

/// The notification that sums up the events beyond what [`PER_TICK`] allows.
pub fn more_payload(count: usize, lang: Lang, tag: &str) -> Payload {
    Payload {
        title: Message::PushMoreTitle.text(lang).to_string(),
        body: Message::PushMoreBody.format(lang, &[("count", &count.to_string())]),
        url: "/".to_string(),
        tag: format!("more:{tag}"),
    }
}

/// How one delivery went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Delivery {
    /// The service took it (any 2xx).
    Delivered(u16),
    /// 404 or 410: the subscription no longer exists.
    Gone { status: u16, body: String },
    /// Anything else: the status when there was an answer, and the start of its body (or what
    /// went wrong before one).
    Failed { status: Option<u16>, body: String },
}

impl Delivery {
    /// What the device's row keeps of a failure; the status first (the Mac's list shows it).
    pub fn error_text(&self) -> Option<String> {
        match self {
            Delivery::Delivered(_) => None,
            Delivery::Gone { status, body }
            | Delivery::Failed {
                status: Some(status),
                body,
            } => Some(if body.is_empty() {
                status.to_string()
            } else {
                format!("{status} {body}")
            }),
            Delivery::Failed { status: None, body } => Some(format!("error {body}")),
        }
    }
}

fn head_of(text: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    flat.chars().take(ERROR_BODY_CHARS).collect()
}

fn now_unix() -> i64 {
    jiff::Timestamp::now().as_second()
}

/// Sends `payload` to `subscription`. Never fails: a failure is the [`Delivery`].
pub async fn deliver(
    state: &AppState,
    vapid: &Vapid,
    subscription: &PushSubscription,
    payload: &Payload,
) -> Delivery {
    let failed = |body: String| Delivery::Failed { status: None, body };
    let hub = &state.remote.push;
    if !hub.endpoint_allowed(&subscription.endpoint) {
        return failed("the endpoint is not one of the allowed delivery services".to_string());
    }
    let Some(public) = URL_SAFE_NO_PAD
        .decode(subscription.p256dh.trim_end_matches('='))
        .ok()
        .and_then(|b| p256::PublicKey::from_sec1_bytes(&b).ok())
    else {
        return failed("the subscription's p256dh key is not valid".to_string());
    };
    let Some(auth) = URL_SAFE_NO_PAD
        .decode(subscription.auth.trim_end_matches('='))
        .ok()
        .filter(|b| b.len() == 16)
    else {
        return failed("the subscription's auth secret is not valid".to_string());
    };
    let auth = web_push_native::Auth::clone_from_slice(&auth);
    let body = match serde_json::to_vec(payload) {
        Ok(body) => body,
        Err(e) => return failed(e.to_string()),
    };
    let encrypted = match web_push_native::encrypt(body, &public, &auth) {
        Ok(encrypted) => encrypted,
        Err(e) => return failed(format!("could not encrypt: {e}")),
    };
    let authorization = match vapid.authorization(&subscription.endpoint, now_unix()) {
        Ok(a) => a,
        Err(e) => return failed(e),
    };
    let client = match hub.client() {
        Ok(client) => client,
        Err(e) => return failed(e),
    };
    let response = client
        .post(&subscription.endpoint)
        .header("TTL", TTL_SECS)
        .header("Urgency", "normal")
        .header("Content-Encoding", "aes128gcm")
        .header("Content-Type", "application/octet-stream")
        .header("Authorization", authorization)
        .body(encrypted)
        .send()
        .await;
    let response = match response {
        Ok(r) => r,
        Err(e) => return failed(head_of(&e.to_string())),
    };
    let status = response.status().as_u16();
    if (200..300).contains(&status) {
        return Delivery::Delivered(status);
    }
    let text = head_of(&response.text().await.unwrap_or_default());
    if status == 404 || status == 410 {
        Delivery::Gone { status, body: text }
    } else {
        Delivery::Failed {
            status: Some(status),
            body: text,
        }
    }
}

/// [`deliver`], then what it came to on the device's row: a delivery clears the error, a 404 or
/// 410 drops the subscription (the row stays, with the error), anything else keeps the error.
pub async fn deliver_and_record(
    state: &AppState,
    vapid: &Vapid,
    device_id: i64,
    subscription: &PushSubscription,
    payload: &Payload,
) -> Delivery {
    let delivery = deliver(state, vapid, subscription, payload).await;
    let endpoint = subscription.endpoint.clone();
    let recorded = match &delivery {
        Delivery::Delivered(_) => {
            blocking_core(&state.service, move |s| {
                s.store().set_device_push_error(device_id, &endpoint, None)
            })
            .await
        }
        Delivery::Gone { .. } => {
            let error = delivery.error_text().unwrap_or_default();
            tracing::info!(device = device_id, %error, "a push subscription is gone; dropping it");
            blocking_core(&state.service, move |s| {
                s.store()
                    .drop_device_push_subscription(device_id, &endpoint, &error)
            })
            .await
        }
        Delivery::Failed { .. } => {
            let error = delivery.error_text().unwrap_or_default();
            tracing::warn!(device = device_id, %error, "could not send a push notification");
            blocking_core(&state.service, move |s| {
                s.store()
                    .set_device_push_error(device_id, &endpoint, Some(&error))
            })
            .await
        }
    };
    if let Err(e) = recorded {
        tracing::warn!(device = device_id, error = %e, "could not record the push result");
    }
    delivery
}

/// The display language of the moment (docs/design.md §44); English when it cannot be read.
pub async fn language(state: &AppState) -> Lang {
    blocking_core(&state.service, |s| s.settings())
        .await
        .map(|s| s.language)
        .unwrap_or_default()
}

/// What a tick found to tell each device, in the order found.
#[derive(Default)]
pub struct PushBatch {
    devices: BTreeMap<i64, (PushSubscription, Vec<NewGithubEvent>)>,
}

impl PushBatch {
    pub(crate) fn add(&mut self, device: i64, sub: &PushSubscription, event: NewGithubEvent) {
        self.devices
            .entry(device)
            .or_insert_with(|| (sub.clone(), Vec::new()))
            .1
            .push(event);
    }

    pub fn is_empty(&self) -> bool {
        self.devices.is_empty()
    }
}

/// Sends what a tick found: at most [`PER_TICK`] notifications per device, the last one summing
/// up the rest when there are more (docs/design.md §97 「送り方」). Devices are told at the same
/// time; for one device the sending stops at the first failure, and nothing is tried again.
pub async fn send_batch(state: &AppState, batch: PushBatch) {
    if batch.is_empty() {
        return;
    }
    let vapid = match vapid(state).await {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(error = %e, "could not get the VAPID key; no push notification is sent");
            return;
        }
    };
    let lang = language(state).await;
    let sends = batch.devices.into_iter().map(|(device, (sub, events))| {
        let vapid = Arc::clone(&vapid);
        async move {
            let total = events.len();
            let mut payloads = Vec::new();
            for (i, event) in events.iter().enumerate() {
                if total > PER_TICK && i >= PER_TICK - 1 {
                    payloads.push(more_payload(total - (PER_TICK - 1), lang, &event.key));
                    break;
                }
                let (owner, name) = event.repo.split_once('/').unwrap_or((&event.repo, ""));
                let (owner, name, number) = (owner.to_string(), name.to_string(), event.number);
                let session = blocking_core(&state.service, move |s| {
                    s.store().first_pull_request_session(&owner, &name, number)
                })
                .await
                .ok()
                .flatten();
                payloads.push(event_payload(event, lang, session));
            }
            for payload in payloads {
                match deliver_and_record(state, &vapid, device, &sub, &payload).await {
                    Delivery::Delivered(_) => {}
                    _ => break,
                }
            }
        }
    });
    futures_util::future::join_all(sends).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_delivery_services_are_allowed() {
        for ok in [
            "https://web.push.apple.com/QGv1",
            "https://fcm.googleapis.com/fcm/send/abc",
            "https://updates.push.services.mozilla.com/wpush/v2/abc",
            "https://WEB.push.apple.com/x",
            "https://db5p.notify.windows.com/?token=1",
        ] {
            assert!(is_allowed_endpoint(ok), "{ok}");
        }
        for bad in [
            "http://web.push.apple.com/x",
            "https://web.push.apple.com:443/x",
            "https://web.push.apple.com:8443/x",
            "https://user@web.push.apple.com/x",
            "https://user:pw@web.push.apple.com/x",
            "https://web.push.apple.com@evil.example/x",
            "https://evil.example\\@web.push.apple.com/x",
            "https://evil.example/web.push.apple.com",
            "https://web.push.apple.com.evil.example/x",
            "https://evilweb.push.apple.com/x",
            "https://push.services.mozilla.com/x",
            "https://.push.services.mozilla.com/x",
            "https://notify.windows.com/x",
            "https://evilnotify.windows.com/x",
            "https://web.push.apple.com./x",
            "https://127.0.0.1/x",
            "https://192.168.0.1/x",
            "https://localhost/x",
            "https://[::1]/x",
            "ftp://web.push.apple.com/x",
            "//web.push.apple.com/x",
            "web.push.apple.com",
            "",
        ] {
            assert!(!is_allowed_endpoint(bad), "{bad}");
        }
    }

    #[test]
    fn the_jwt_is_an_es256_token_of_the_origin() {
        let vapid = Vapid::from_secret_b64(&new_secret_b64()).unwrap();
        let auth = vapid
            .authorization("https://fcm.googleapis.com/fcm/send/abc", 1_000)
            .unwrap();
        let rest = auth.strip_prefix("vapid t=").unwrap();
        let (jwt, k) = rest.split_once(", k=").unwrap();
        assert_eq!(k, vapid.public_key);
        let parts: Vec<&str> = jwt.split('.').collect();
        assert_eq!(parts.len(), 3);
        let header: serde_json::Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).unwrap()).unwrap();
        assert_eq!(header["alg"], "ES256");
        let claims: serde_json::Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
        assert_eq!(claims["aud"], "https://fcm.googleapis.com");
        assert_eq!(claims["exp"], 1_000 + 12 * 3600);
        assert_eq!(claims["sub"], "https://serpiff.com");
        // The signature verifies with the public key.
        use p256::ecdsa::signature::Verifier as _;
        let sig = Signature::from_slice(&URL_SAFE_NO_PAD.decode(parts[2]).unwrap()).unwrap();
        vapid
            .signing
            .verifying_key()
            .verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &sig)
            .unwrap();
        // The public key is the 65-byte uncompressed point.
        assert_eq!(URL_SAFE_NO_PAD.decode(&vapid.public_key).unwrap().len(), 65);
    }

    fn event(kind: GithubEventKind) -> NewGithubEvent {
        NewGithubEvent {
            key: "k1".into(),
            kind,
            repo: "noi/serpiff".into(),
            number: 7,
            title: "Fix the poller".into(),
            url: "https://github.com/noi/serpiff/pull/7#c".into(),
            author: Some("alice".into()),
            author_is_bot: false,
            head: None,
            state: None,
            path: None,
            body: "looks\ngood to me".into(),
            body_truncated: false,
            occurred_at: "2026-12-03T00:00:00Z".into(),
        }
    }

    #[test]
    fn the_wording_follows_the_design_in_both_languages() {
        let p = event_payload(&event(GithubEventKind::Comment), Lang::Ja, None);
        assert_eq!(p.title, "コメント · noi/serpiff#7");
        assert_eq!(p.body, "alice: looks good to me");
        assert_eq!(
            p.url,
            "/?pr=https%3A%2F%2Fgithub%2Ecom%2Fnoi%2Fserpiff%2Fpull%2F7"
        );
        assert_eq!(p.tag, "k1");
        let p = event_payload(&event(GithubEventKind::Comment), Lang::En, Some(12));
        assert_eq!(p.url, "/?session=12");

        let mut bot = event(GithubEventKind::Comment);
        bot.author_is_bot = true;
        assert_eq!(
            event_payload(&bot, Lang::En, None).body,
            "alice (bot): looks good to me"
        );
        let mut approve = event(GithubEventKind::Review);
        approve.state = Some("APPROVED".into());
        approve.body = String::new();
        let p = event_payload(&approve, Lang::Ja, None);
        assert_eq!(
            (p.title.as_str(), p.body.as_str()),
            ("Approve · noi/serpiff#7", "Fix the poller")
        );
        approve.state = Some("CHANGES_REQUESTED".into());
        assert_eq!(
            event_payload(&approve, Lang::Ja, None).title,
            "変更の依頼 · noi/serpiff#7"
        );
        approve.state = Some("COMMENTED".into());
        approve.body = "hm".into();
        assert_eq!(
            event_payload(&approve, Lang::Ja, None).title,
            "レビュー · noi/serpiff#7"
        );

        let mut review = event(GithubEventKind::ReviewRequested);
        review.author = None;
        let p = event_payload(&review, Lang::Ja, None);
        assert_eq!(
            (p.title.as_str(), p.body.as_str()),
            ("レビュー依頼 · noi/serpiff#7", "Fix the poller")
        );
        review.author = Some("bob".into());
        assert_eq!(
            event_payload(&review, Lang::Ja, None).body,
            "Fix the poller\nbobから"
        );
        let p = event_payload(&event(GithubEventKind::CiFailed), Lang::Ja, None);
        assert_eq!(
            (p.title.as_str(), p.body.as_str()),
            ("CIが失敗 · noi/serpiff#7", "Fix the poller")
        );
        assert_eq!(
            event_payload(&event(GithubEventKind::CiPassed), Lang::En, None).title,
            "CI passed · noi/serpiff#7"
        );
        assert_eq!(more_payload(3, Lang::Ja, "k").body, "ほか3件");
        assert_eq!(more_payload(3, Lang::En, "k").body, "3 more");
    }

    #[test]
    fn a_long_title_is_cut_before_the_author_and_the_author_stays() {
        let mut e = event(GithubEventKind::ReviewRequested);
        e.title = "t".repeat(300);
        e.author = Some("alice".into());
        let p = event_payload(&e, Lang::En, None);
        assert!(p.body.ends_with("\nfrom alice"), "{}", p.body);
        assert_eq!(p.body.chars().count(), BODY_CHARS);
        assert!(p.body.contains('…'));
    }

    #[test]
    fn the_body_is_cut_to_120_characters() {
        let mut e = event(GithubEventKind::Comment);
        e.body = "あ".repeat(500);
        let p = event_payload(&e, Lang::En, None);
        assert_eq!(p.body.chars().count(), BODY_CHARS);
        assert!(p.body.ends_with('…'));
    }

    #[test]
    fn an_error_text_starts_with_the_status() {
        let gone = Delivery::Gone {
            status: 410,
            body: "expired".into(),
        };
        assert_eq!(gone.error_text().as_deref(), Some("410 expired"));
        let bare = Delivery::Failed {
            status: Some(503),
            body: String::new(),
        };
        assert_eq!(bare.error_text().as_deref(), Some("503"));
        let net = Delivery::Failed {
            status: None,
            body: "timed out".into(),
        };
        assert_eq!(net.error_text().as_deref(), Some("error timed out"));
        assert_eq!(Delivery::Delivered(201).error_text(), None);
    }
}
