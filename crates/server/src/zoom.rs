//! The app's way to read and write the `ui_zoom` setting without HTTP (docs/design.md §57
//! 「保存」): the View menu's zoom items and the startup application of the saved zoom. The web
//! does not see `ui_zoom` (it is not in `Settings`), so there is no route and no SSE event.

use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serpiff_core::session::SessionService;

/// Reads and writes `ui_zoom` for the app. The app creates it and passes it in
/// [`ServeOptions::zoom_control`](crate::ServeOptions::zoom_control); the server binds its
/// service to it at startup, before `on_listening` (like [`LanguageControl`](crate::LanguageControl)).
#[derive(Default)]
pub struct ZoomControl {
    service: OnceLock<Arc<SessionService>>,
    /// The number of the latest [`set`](Self::set) call.
    latest: Arc<AtomicU64>,
    /// Held while a call checks that it is still the latest and writes.
    serial: Arc<Mutex<()>>,
}

impl ZoomControl {
    pub fn new() -> Self {
        Self::default()
    }

    /// Connects the store (through `service`). Called by the server at startup; a second call
    /// is ignored.
    pub(crate) fn bind(&self, service: Arc<SessionService>) {
        if self.service.set(service).is_err() {
            tracing::warn!("ZoomControl is already bound; ignoring the second bind");
        }
    }

    /// The saved zoom in percent, one of [`serpiff_core::ui_zoom::STEPS`] (a missing or
    /// unreadable value is 100, one that is no step is rounded). Reads the store on the calling
    /// thread, so it is for the app's startup. Fails when the server has not started yet.
    pub fn get(&self) -> anyhow::Result<u32> {
        let service = self
            .service
            .get()
            .ok_or_else(|| anyhow::anyhow!("the server has not started yet"))?;
        Ok(service.store().ui_zoom()?)
    }

    /// Saves the zoom (`percent`; the database goes through `spawn_blocking`). The future fails
    /// when the server has not started yet. Calls are numbered when `set` is called (not when
    /// the future is first polled), and a call that a newer one has superseded by the time its
    /// write would run skips it (and returns `Ok`), so the last call wins even when the futures
    /// run out of order (quick clicks on the menu).
    pub fn set(&self, percent: u32) -> impl Future<Output = anyhow::Result<()>> + Send + 'static {
        let service = self.service.get().map(Arc::clone);
        let number = self.latest.fetch_add(1, Ordering::SeqCst) + 1;
        let latest = Arc::clone(&self.latest);
        let serial = Arc::clone(&self.serial);
        async move {
            let service =
                service.ok_or_else(|| anyhow::anyhow!("the server has not started yet"))?;
            tokio::task::spawn_blocking(move || {
                let _held = serial.lock().unwrap();
                if latest.load(Ordering::SeqCst) != number {
                    return Ok(());
                }
                service.store().set_ui_zoom(percent)
            })
            .await
            .map_err(|e| anyhow::anyhow!("the zoom write did not finish: {e}"))?
            .map_err(|e| anyhow::anyhow!("failed to save the view zoom: {e}"))
        }
    }
}
