//! The app's way to write the `ui_language` setting without HTTP (docs/design.md §44
//! "メニュー": the App menu's `Language` submenu, usable before the consent is given).

use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use tokio::sync::broadcast;

use serpiff_core::session::{SessionService, SettingsPatch};
use serpiff_i18n::UiLanguage;

use crate::state::Event;

struct Bound {
    service: Arc<SessionService>,
    events: broadcast::Sender<Event>,
}

/// Writes `ui_language` for the app. The app creates it and passes it in
/// [`ServeOptions::language_control`](crate::ServeOptions::language_control); the server
/// binds its service and SSE sender to it at startup.
#[derive(Default)]
pub struct LanguageControl {
    bound: OnceLock<Bound>,
    /// The number of the latest [`set`](Self::set) call.
    latest: Arc<AtomicU64>,
    /// Held while a call checks that it is still the latest and writes.
    serial: Arc<Mutex<()>>,
}

impl LanguageControl {
    pub fn new() -> Self {
        Self::default()
    }

    /// Connects the store (through `service`) and the SSE sender. Called by the server at
    /// startup; a second call is ignored.
    pub(crate) fn bind(&self, service: Arc<SessionService>, events: broadcast::Sender<Event>) {
        if self.bound.set(Bound { service, events }).is_err() {
            tracing::warn!("LanguageControl is already bound; ignoring the second bind");
        }
    }

    /// Sets `ui_language`, the same write as `PUT /api/settings` (the database goes through
    /// `spawn_blocking`; `settings_updated` is sent only when the value changed), so the
    /// server's language hook and the web's Settings follow. The future fails when the server
    /// has not started yet. Calls are numbered when `set` is called (not when the future is
    /// first polled), and a call that a newer one has superseded by the time its write would
    /// run skips it (and returns `Ok`), so the last call wins even when the futures run out of
    /// order (two quick clicks on the menu).
    pub fn set(
        &self,
        value: UiLanguage,
    ) -> impl Future<Output = anyhow::Result<()>> + Send + 'static {
        let bound = self
            .bound
            .get()
            .map(|b| (Arc::clone(&b.service), b.events.clone()));
        let number = self.latest.fetch_add(1, Ordering::SeqCst) + 1;
        let latest = Arc::clone(&self.latest);
        let serial = Arc::clone(&self.serial);
        async move {
            let (service, events) =
                bound.ok_or_else(|| anyhow::anyhow!("the server has not started yet"))?;
            let patch = SettingsPatch {
                ui_language: Some(value),
                ..Default::default()
            };
            crate::routes::settings::apply_patch_if(
                &service,
                &events,
                patch,
                Some(serial),
                move || latest.load(Ordering::SeqCst) == number,
            )
            .await
            .map_err(|e| anyhow::anyhow!("failed to save the display language: {e:?}"))?;
            Ok(())
        }
    }
}
