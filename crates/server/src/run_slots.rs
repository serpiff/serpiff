//! The per-session "one `claude` run at a time" bookkeeping shared by
//! Suggestions (docs/design.md §24) and Question (§41): which session has a
//! run in flight, how to stop it, and the watcher that closes a run whose
//! task panicked. Each feature owns its own [`RunSlots`], so the same session
//! can have one Suggestions run and one Question turn going at once.

use std::collections::HashMap;
use std::future::Future;
use std::sync::Mutex;

use serpiff_core::store::SessionId;
use tokio_util::sync::CancellationToken;

struct Slot {
    /// `0` for the instant between reserving the slot and the row insert.
    run_id: i64,
    /// Which reservation this is: a late `set_run_id` / `release_reservation`
    /// of an earlier one (torn down meanwhile) must not touch a later one.
    generation: u64,
    cancel: CancellationToken,
}

/// Which session has a run in flight. One per feature and server.
#[derive(Default)]
pub struct RunSlots {
    running: Mutex<HashMap<SessionId, Slot>>,
    next_generation: std::sync::atomic::AtomicU64,
}

impl RunSlots {
    /// Takes `session`'s one run slot, or `None` if it is taken.
    /// The generation identifies this reservation to `set_run_id` and
    /// `release_reservation`.
    pub(crate) fn reserve(&self, session: SessionId) -> Option<(CancellationToken, u64)> {
        let mut running = self.running.lock().unwrap();
        if running.contains_key(&session) {
            return None;
        }
        let cancel = CancellationToken::new();
        let generation = self
            .next_generation
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            + 1;
        running.insert(
            session,
            Slot {
                run_id: 0,
                generation,
                cancel: cancel.clone(),
            },
        );
        Some((cancel, generation))
    }

    /// Binds reservation `generation` to its row. `false` when that
    /// reservation is no longer there (the session was torn down meanwhile,
    /// and perhaps reserved again by another start): the caller must not
    /// start the task, and closes the row itself.
    pub(crate) fn set_run_id(&self, session: SessionId, generation: u64, run_id: i64) -> bool {
        match self.running.lock().unwrap().get_mut(&session) {
            Some(r) if r.run_id == 0 && r.generation == generation => {
                r.run_id = run_id;
                true
            }
            _ => false,
        }
    }

    /// The row id `session`'s slot is bound to (`None` when there is no slot,
    /// or it is still only a reservation).
    pub(crate) fn run_id(&self, session: SessionId) -> Option<i64> {
        self.running
            .lock()
            .unwrap()
            .get(&session)
            .map(|r| r.run_id)
            .filter(|&id| id != 0)
    }

    /// Frees reservation `generation` that never got a row — only if it is
    /// still that reservation.
    pub(crate) fn release_reservation(&self, session: SessionId, generation: u64) {
        let mut running = self.running.lock().unwrap();
        if running
            .get(&session)
            .is_some_and(|r| r.run_id == 0 && r.generation == generation)
        {
            running.remove(&session);
        }
    }

    /// Frees the slot bound to `run_id` — only if it still is.
    pub(crate) fn release(&self, session: SessionId, run_id: i64) {
        let mut running = self.running.lock().unwrap();
        if running.get(&session).is_some_and(|r| r.run_id == run_id) {
            running.remove(&session);
        }
    }

    /// Whether `session` holds a run slot (even one whose row is not
    /// inserted yet). A `running` row with no slot belongs to a task that is
    /// gone.
    pub(crate) fn has_slot(&self, session: SessionId) -> bool {
        self.running.lock().unwrap().contains_key(&session)
    }

    /// Stops `session`'s run, whichever it is (session deletion).
    pub(crate) fn cancel_session(&self, session: SessionId) {
        if let Some(r) = self.running.lock().unwrap().remove(&session) {
            r.cancel.cancel();
        }
    }

    /// Stops `run_id` if it is `session`'s run in flight (ids must match).
    /// `false` when it is not running.
    pub(crate) fn cancel_run(&self, session: SessionId, run_id: i64) -> bool {
        let mut running = self.running.lock().unwrap();
        // Only the run the slot is bound to: a reservation (id 0) belongs to
        // a start that has not got its row yet, and is not this run's.
        if run_id != 0 && running.get(&session).is_some_and(|r| r.run_id == run_id) {
            let r = running.remove(&session).expect("just checked");
            r.cancel.cancel();
            true
        } else {
            false
        }
    }
}

/// Spawns `task` and a watcher that runs `on_panic` if `task` panics: nothing
/// else would close the run's row or free its slot then.
pub(crate) fn spawn_watched(
    task: impl Future<Output = ()> + Send + 'static,
    on_panic: impl Future<Output = ()> + Send + 'static,
) {
    let handle = tokio::spawn(task);
    tokio::spawn(async move {
        if let Err(e) = handle.await
            && e.is_panic()
        {
            on_panic.await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_has_one_slot_and_only_its_owner_frees_it() {
        let slots = RunSlots::default();
        let s = SessionId(1);
        let (_, generation) = slots.reserve(s).unwrap();
        assert!(slots.reserve(s).is_none());
        assert!(slots.has_slot(s));
        // Another run's id does not free it.
        assert!(slots.set_run_id(s, generation, 7));
        slots.release(s, 0);
        slots.release_reservation(s, generation);
        assert!(slots.has_slot(s));
        assert_eq!(slots.run_id(s), Some(7));
        slots.release(s, 7);
        assert!(!slots.has_slot(s));
    }

    #[test]
    fn cancel_run_needs_the_same_id_and_never_stops_a_reservation() {
        let slots = RunSlots::default();
        let s = SessionId(1);
        let (token, generation) = slots.reserve(s).unwrap();
        // A reservation has no row yet: a cancel of another turn leaves it.
        assert!(!slots.cancel_run(s, 5));
        assert!(!slots.cancel_run(s, 0));
        assert!(!token.is_cancelled());
        assert_eq!(slots.run_id(s), None);
        assert!(slots.set_run_id(s, generation, 8));
        assert!(!slots.cancel_run(s, 9));
        assert!(!token.is_cancelled());
        assert!(slots.cancel_run(s, 8));
        assert!(token.is_cancelled());
        assert!(!slots.has_slot(s));
    }

    #[test]
    fn a_late_set_run_id_cannot_bind_a_later_reservation() {
        let slots = RunSlots::default();
        let s = SessionId(1);
        let (_, a) = slots.reserve(s).unwrap();
        // A's session is torn down, then B reserves.
        slots.cancel_session(s);
        assert!(!slots.set_run_id(s, a, 3));
        let (token_b, b) = slots.reserve(s).unwrap();
        assert_ne!(a, b);
        // A's late bind and release leave B's reservation alone.
        assert!(!slots.set_run_id(s, a, 3));
        slots.release_reservation(s, a);
        assert!(slots.has_slot(s));
        assert_eq!(slots.run_id(s), None);
        assert!(!token_b.is_cancelled());
        // B binds as usual, once.
        assert!(slots.set_run_id(s, b, 4));
        assert!(!slots.set_run_id(s, b, 5));
        assert_eq!(slots.run_id(s), Some(4));
    }
}
