//! Hand-made requests go before background ones (docs/design.md §72 "手での
//! 操作を優先する").
//!
//! Requests to a language server are not queued (see [`crate::LspServer`]'s
//! module doc): they run side by side. The call marks of the diff (§72) ask
//! for a lot of `definition`s in the background, and must not make a hover or
//! a peek the reader asked for slower. Each [`crate::LspServer`] therefore
//! counts the hand-made requests running right now ([`Priority::foreground`],
//! an RAII guard) and lets a background request out only through
//! [`Priority::background_slot`]: at most [`BACKGROUND_LIMIT`] at a time, and
//! none starts while a hand-made request is running. A background request
//! already out is not stopped.

use std::sync::Arc;

use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};

/// How many background requests may run at once on one language server.
pub const BACKGROUND_LIMIT: usize = 2;

pub(crate) struct Priority {
    /// The number of hand-made requests running.
    foreground: watch::Sender<usize>,
    background: Arc<Semaphore>,
}

impl Priority {
    pub(crate) fn new() -> Self {
        Priority {
            foreground: watch::channel(0).0,
            background: Arc::new(Semaphore::new(BACKGROUND_LIMIT)),
        }
    }

    pub(crate) fn foreground(&self) -> ForegroundGuard {
        self.foreground.send_modify(|n| *n += 1);
        ForegroundGuard {
            tx: self.foreground.clone(),
        }
    }

    pub(crate) fn foreground_count(&self) -> usize {
        *self.foreground.borrow()
    }

    pub(crate) async fn background_slot(&self) -> BackgroundSlot {
        let mut rx = self.foreground.subscribe();
        loop {
            // Waits until no hand-made request is running (the sender lives
            // as long as `self`, which this borrows).
            let _ = rx.wait_for(|n| *n == 0).await;
            let Ok(permit) = Arc::clone(&self.background).acquire_owned().await else {
                // Never closed; here for completeness.
                std::future::pending::<()>().await;
                unreachable!();
            };
            // A hand-made request may have come while waiting for the permit.
            if *rx.borrow() == 0 {
                return BackgroundSlot { _permit: permit };
            }
            drop(permit);
        }
    }
}

/// One hand-made request running; see [`crate::LspServer::foreground`].
#[must_use = "the guard counts the request only while it is held"]
pub struct ForegroundGuard {
    tx: watch::Sender<usize>,
}

impl Drop for ForegroundGuard {
    fn drop(&mut self) {
        self.tx.send_modify(|n| *n = n.saturating_sub(1));
    }
}

/// One background request allowed to run; see
/// [`crate::LspServer::background_slot`]. Frees its place when dropped.
#[must_use = "the slot is held while the background request runs"]
pub struct BackgroundSlot {
    _permit: OwnedSemaphorePermit,
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[tokio::test]
    async fn a_background_slot_waits_while_a_foreground_request_runs() {
        let priority = Arc::new(Priority::new());
        let guard = priority.foreground();
        assert_eq!(priority.foreground_count(), 1);
        let waiting = {
            let priority = Arc::clone(&priority);
            tokio::spawn(async move { priority.background_slot().await })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!waiting.is_finished(), "the background request went out");
        drop(guard);
        let slot = tokio::time::timeout(Duration::from_secs(2), waiting)
            .await
            .expect("slot after the foreground ended")
            .expect("task");
        drop(slot);
        assert_eq!(priority.foreground_count(), 0);
    }

    #[tokio::test]
    async fn the_slot_waits_until_every_foreground_request_has_ended() {
        let priority = Arc::new(Priority::new());
        let first = priority.foreground();
        let second = priority.foreground();
        let waiting = {
            let priority = Arc::clone(&priority);
            tokio::spawn(async move { priority.background_slot().await })
        };
        drop(first);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!waiting.is_finished());
        drop(second);
        let _slot = tokio::time::timeout(Duration::from_secs(2), waiting)
            .await
            .expect("slot")
            .expect("task");
    }

    #[tokio::test]
    async fn at_most_two_background_requests_run_at_once() {
        let priority = Arc::new(Priority::new());
        let first = priority.background_slot().await;
        let second = priority.background_slot().await;
        let third = {
            let priority = Arc::clone(&priority);
            tokio::spawn(async move { priority.background_slot().await })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!third.is_finished(), "a third background request went out");
        drop(first);
        let third = tokio::time::timeout(Duration::from_secs(2), third)
            .await
            .expect("the freed place")
            .expect("task");
        drop((second, third));
    }

    #[tokio::test]
    async fn a_foreground_request_arriving_while_the_permit_is_awaited_gives_it_back() {
        let priority = Arc::new(Priority::new());
        let first = priority.background_slot().await;
        let _second = priority.background_slot().await;
        // The third is past the foreground check and waits for a permit.
        let third = {
            let priority = Arc::clone(&priority);
            tokio::spawn(async move { priority.background_slot().await })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        let foreground = priority.foreground();
        // A permit is freed: the third takes it, sees the hand-made request,
        // and gives it back instead of going out.
        drop(first);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!third.is_finished(), "went out beside a hand-made request");
        assert_eq!(priority.background.available_permits(), 1);
        drop(foreground);
        let _slot = tokio::time::timeout(Duration::from_secs(2), third)
            .await
            .expect("slot once the foreground ended")
            .expect("task");
    }
}
