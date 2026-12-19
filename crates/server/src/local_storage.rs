//! The app's way to read and write the `app_local_storage` setting without HTTP (docs/design.md
//! §64 「保存」): the page hands its `serpiff-` localStorage to the app, which saves it here, and
//! the app reads it back when it creates the window. Not in `Settings`, so there is no route and
//! no SSE event.

use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serpiff_core::session::SessionService;

/// Reads and writes `app_local_storage` for the app. Created by the app and passed in
/// [`ServeOptions::local_storage_control`](crate::ServeOptions::local_storage_control); the
/// server binds its service to it at startup, before `on_listening` (like [`ZoomControl`](crate::ZoomControl)).
#[derive(Default)]
pub struct LocalStorageControl {
    service: OnceLock<Arc<SessionService>>,
    /// The number of the latest [`set`](Self::set) call.
    latest: Arc<AtomicU64>,
    /// Held while a call checks that it is still the latest and writes.
    serial: Arc<Mutex<()>>,
    /// Set when the store was bound but reading the saved value failed: writing then could
    /// replace a value that is still in the database with the page's defaults.
    read_failed: AtomicBool,
}

impl LocalStorageControl {
    pub fn new() -> Self {
        Self::default()
    }

    /// Connects the store (through `service`). Called by the server at startup; a second call
    /// is ignored.
    pub(crate) fn bind(&self, service: Arc<SessionService>) {
        if self.service.set(service).is_err() {
            tracing::warn!("LocalStorageControl is already bound; ignoring the second bind");
        }
    }

    /// The saved JSON text, `None` when nothing is saved. Reads the store on the calling
    /// thread, so it is for the app's startup. Fails when the server has not started yet (this
    /// does not count as a failed read) or when the read fails (from then on
    /// [`writes_refused`](Self::writes_refused) is true for this launch; docs/design.md §64
    /// 「戻し方」).
    pub fn get(&self) -> anyhow::Result<Option<String>> {
        let service = self
            .service
            .get()
            .ok_or_else(|| anyhow::anyhow!("the server has not started yet"))?;
        self.note_read(service.store().app_local_storage())
    }

    /// Passes a read's result on, remembering a failure.
    fn note_read<T>(&self, read: serpiff_core::error::Result<T>) -> anyhow::Result<T> {
        read.map_err(|e| {
            self.read_failed.store(true, Ordering::SeqCst);
            anyhow::Error::from(e)
        })
    }

    /// Whether the startup read failed, so the app must refuse the page's saves for this launch.
    pub fn writes_refused(&self) -> bool {
        self.read_failed.load(Ordering::SeqCst)
    }

    /// Saves `json` (already checked by the caller; the database goes through
    /// `spawn_blocking`). Calls are numbered when `set` is called, and one that a newer call has
    /// superseded by the time its write would run skips it (and returns `Ok`), so the last call
    /// wins even when the futures run out of order.
    pub fn set(&self, json: String) -> impl Future<Output = anyhow::Result<()>> + Send + 'static {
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
                service.store().set_app_local_storage(&json)
            })
            .await
            .map_err(|e| anyhow::anyhow!("the local storage write did not finish: {e}"))?
            .map_err(|e| anyhow::anyhow!("failed to save the local storage: {e}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn get_before_bind_fails_without_refusing_writes() {
        let control = LocalStorageControl::new();
        assert!(control.get().is_err());
        assert!(!control.writes_refused());
    }

    #[test]
    fn a_good_read_does_not_refuse_writes() {
        let control = LocalStorageControl::new();
        assert_eq!(control.note_read(Ok(None::<String>)).unwrap(), None);
        assert!(!control.writes_refused());
    }

    #[test]
    fn a_failed_read_refuses_writes() {
        let control = LocalStorageControl::new();
        let failed: serpiff_core::error::Result<Option<String>> = Err(
            serpiff_core::error::Error::Io(std::io::Error::other("disk")),
        );
        assert!(control.note_read(failed).is_err());
        assert!(control.writes_refused());
    }
}
