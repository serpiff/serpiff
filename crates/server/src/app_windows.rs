//! The app's way to read and write the `app_windows` setting without HTTP (docs/design.md §89
//! 「覚えておく枠と mode」): the app reads the saved set of windows when it starts and writes it
//! when a window opens or closes. Not in `Settings`, so there is no route and no SSE event.

use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serpiff_core::session::SessionService;

/// Reads and writes `app_windows` for the app. Created by the app and passed in
/// [`ServeOptions::app_windows_control`](crate::ServeOptions::app_windows_control); the server
/// binds its service to it at startup, before `on_listening` (like [`ZoomControl`](crate::ZoomControl)).
#[derive(Default)]
pub struct AppWindowsControl {
    service: OnceLock<Arc<SessionService>>,
    /// The number of the latest [`set`](Self::set) call.
    latest: Arc<AtomicU64>,
    /// Held while a call checks that it is still the latest and writes.
    serial: Arc<Mutex<()>>,
}

impl AppWindowsControl {
    pub fn new() -> Self {
        Self::default()
    }

    /// Connects the store (through `service`). Called by the server at startup; a second call
    /// is ignored.
    pub(crate) fn bind(&self, service: Arc<SessionService>) {
        if self.service.set(service).is_err() {
            tracing::warn!("AppWindowsControl is already bound; ignoring the second bind");
        }
    }

    /// The saved JSON text, `None` when nothing is saved. Reads the store on the calling
    /// thread, so it is for the app's startup. Fails when the server has not started yet.
    pub fn get(&self) -> anyhow::Result<Option<String>> {
        let service = self
            .service
            .get()
            .ok_or_else(|| anyhow::anyhow!("the server has not started yet"))?;
        Ok(service.store().app_windows()?)
    }

    /// Saves the open windows (`json` from [`serpiff_core::app_windows::to_setting`]; `None`
    /// removes the row; the database goes through `spawn_blocking`). Calls are numbered when
    /// `set` is called, and one that a newer call has superseded by the time its write would
    /// run skips it (and returns `Ok`), so the last call wins even when the futures run out of
    /// order.
    pub fn set(
        &self,
        json: Option<String>,
    ) -> impl Future<Output = anyhow::Result<()>> + Send + 'static {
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
                service.store().set_app_windows(json.as_deref())
            })
            .await
            .map_err(|e| anyhow::anyhow!("the app windows write did not finish: {e}"))?
            .map_err(|e| anyhow::anyhow!("failed to save the app windows: {e}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn get_before_bind_fails() {
        assert!(AppWindowsControl::new().get().is_err());
    }
}
