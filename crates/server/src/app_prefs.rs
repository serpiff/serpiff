//! The app's way to read and write the `app_prefs` setting without HTTP (docs/design.md §102):
//! the page sends a patch of the display preferences, the app lays it over the saved value and
//! saves it, and the app reads the value when it creates a window. Not in `Settings`, so there is
//! no route and no SSE event.

use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serpiff_core::session::SessionService;

/// Reads and writes `app_prefs` for the app. Created by the app and passed in
/// [`ServeOptions::app_prefs_control`](crate::ServeOptions::app_prefs_control); the server binds
/// its service to it at startup, before `on_listening` (like [`LocalStorageControl`](crate::LocalStorageControl)).
#[derive(Default)]
pub struct AppPrefsControl {
    service: OnceLock<Arc<SessionService>>,
    /// Held while a save reads, merges and writes, so two patches never overwrite each other.
    serial: Arc<Mutex<()>>,
    /// Set when reading the saved value failed: saving then could replace a value that is still
    /// in the database (§102 「保存」: 起動時に読めなかった起動では保存しない).
    read_failed: AtomicBool,
}

impl AppPrefsControl {
    pub fn new() -> Self {
        Self::default()
    }

    /// Connects the store (through `service`). Called by the server at startup; a second call
    /// is ignored.
    pub(crate) fn bind(&self, service: Arc<SessionService>) {
        if self.service.set(service).is_err() {
            tracing::warn!("AppPrefsControl is already bound; ignoring the second bind");
        }
    }

    /// The saved JSON text, `None` when nothing is saved. Reads the store on the calling thread
    /// (a window is being created). Fails when the server has not started yet or when the read
    /// fails. Does not mark anything: a failed read here only means this window gets no embedded
    /// value (docs/design.md §102 「保存」).
    pub fn get(&self) -> anyhow::Result<Option<String>> {
        let service = self
            .service
            .get()
            .ok_or_else(|| anyhow::anyhow!("the server has not started yet"))?;
        Ok(service.store().app_prefs()?)
    }

    /// The read at startup, before the first window is created. A failed read (not "the server
    /// has not started yet") marks this launch: [`writes_refused`](Self::writes_refused) is true
    /// from then on, so the saved value in the database is never replaced by a save made from
    /// defaults. Only this read marks.
    pub fn get_at_startup(&self) -> anyhow::Result<Option<String>> {
        let service = self
            .service
            .get()
            .ok_or_else(|| anyhow::anyhow!("the server has not started yet"))?;
        service.store().app_prefs().map_err(|e| {
            self.read_failed.store(true, Ordering::SeqCst);
            anyhow::Error::from(e)
        })
    }

    /// Whether the startup read failed, so every save of this launch is refused.
    pub fn writes_refused(&self) -> bool {
        self.read_failed.load(Ordering::SeqCst)
    }

    /// Lays `patch` over the saved value, saves it and returns the whole (JSON text). The read,
    /// the merge, the write and `on_saved` run under one lock on a blocking thread, so the order
    /// `on_saved` is called in is the order the database was written in (the app sends
    /// `app-prefs-changed` from it). A bad patch, a result over the limit, or a refused launch is
    /// an error: nothing is written and `on_saved` is not called.
    ///
    /// Order within one window is the caller's: the page waits for a save to return before it
    /// sends the next (docs/design.md §102 「保存」), since commands may not run in the order they
    /// arrive.
    pub fn save(
        &self,
        patch: String,
        on_saved: impl FnOnce(&str) + Send + 'static,
    ) -> impl Future<Output = anyhow::Result<String>> + Send + 'static {
        let service = self.service.get().map(Arc::clone);
        let serial = Arc::clone(&self.serial);
        let refused = self.writes_refused();
        async move {
            let service =
                service.ok_or_else(|| anyhow::anyhow!("the server has not started yet"))?;
            tokio::task::spawn_blocking(move || {
                save_locked(service.store(), &serial, refused, &patch, on_saved)
            })
            .await
            .map_err(|e| anyhow::anyhow!("the app prefs write did not finish: {e}"))?
        }
    }
}

fn save_locked(
    store: &serpiff_core::store::Store,
    serial: &Mutex<()>,
    refused: bool,
    patch: &str,
    on_saved: impl FnOnce(&str),
) -> anyhow::Result<String> {
    if refused {
        anyhow::bail!("the saved app prefs could not be read at startup");
    }
    let _held = serial.lock().unwrap();
    let saved = store
        .app_prefs()
        .map_err(|e| anyhow::anyhow!("failed to read the app prefs: {e}"))?;
    let merged = serpiff_core::app_prefs::merge_patch(saved.as_deref(), patch)
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    store
        .set_app_prefs(&merged)
        .map_err(|e| anyhow::anyhow!("failed to save the app prefs: {e}"))?;
    on_saved(&merged);
    Ok(merged)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serpiff_core::store::Store;

    #[test]
    fn get_before_bind_fails_without_refusing_writes() {
        let control = AppPrefsControl::new();
        assert!(control.get().is_err());
        assert!(control.get_at_startup().is_err());
        assert!(!control.writes_refused());
    }

    fn save(
        store: &Store,
        refused: bool,
        patch: &str,
        log: &Mutex<Vec<String>>,
    ) -> anyhow::Result<String> {
        save_locked(store, &Mutex::new(()), refused, patch, |all| {
            log.lock().unwrap().push(all.to_string());
        })
    }

    #[test]
    fn saves_of_different_keys_both_stay_and_the_callback_follows_the_write_order() {
        let store = Store::open_in_memory().unwrap();
        let log = Mutex::new(Vec::new());
        save(&store, false, r#"{"a":"1"}"#, &log).unwrap();
        let all = save(&store, false, r#"{"b":true}"#, &log).unwrap();
        assert_eq!(all, r#"{"a":"1","b":true}"#);
        assert_eq!(store.app_prefs().unwrap().as_deref(), Some(all.as_str()));
        assert_eq!(*log.lock().unwrap(), [r#"{"a":"1"}"#.to_string(), all]);
    }

    #[test]
    fn a_bad_patch_changes_nothing_and_sends_nothing() {
        let store = Store::open_in_memory().unwrap();
        let log = Mutex::new(Vec::new());
        save(&store, false, r#"{"a":"1"}"#, &log).unwrap();
        for bad in [r#"{"a":[1]}"#, "[]", "nope"] {
            assert!(save(&store, false, bad, &log).is_err());
        }
        assert_eq!(store.app_prefs().unwrap().as_deref(), Some(r#"{"a":"1"}"#));
        assert_eq!(log.lock().unwrap().len(), 1);
    }

    #[test]
    fn a_refused_launch_writes_nothing() {
        let store = Store::open_in_memory().unwrap();
        let log = Mutex::new(Vec::new());
        assert!(save(&store, true, r#"{"a":"1"}"#, &log).is_err());
        assert_eq!(store.app_prefs().unwrap(), None);
        assert!(log.lock().unwrap().is_empty());
    }
}
