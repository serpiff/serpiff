//! The dialogs the app itself raises (updates, menu actions that failed), shown by the page
//! (docs/design.md §48 「アプリ内の確認と知らせ」, 「アプリ（Rust）から出すダイアログ」).
//!
//! Rust keeps a queue of what is to be shown (an id, a kind and its values: versions, error text,
//! the log path; the words are the web dictionary's `appDialog.*`). Each entry belongs to one window
//! (docs/design.md §89 「ウィンドウの枠」): the one that was the target when it was queued, or the
//! one that stays when that one is closed ([`reassign`]). That window is only told that the queue
//! changed ([`CHANGED_EVENT`]); its page fetches its entries with [`get_app_dialogs`] at start and on
//! every event, shows the first one and answers with [`answer_app_dialog`] (by id, from any window).
//! A dialog therefore outlives a page reload: the reloaded page shows it again, so nothing waits
//! for an answer that can no longer come, and `UpdaterState` is never left busy.
//!
//! The Rust side asks like the OS dialogs it replaces did: [`ask_update`] and [`notify`] are
//! `async` and return when the user has answered (no time limit). [`show`] is for a caller that
//! has nothing to wait for (the menu).

use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

use crate::windows::Slot;
use tokio::sync::oneshot;

/// Sent to the window when the queue changed; carries nothing (the page asks for the queue).
pub const CHANGED_EVENT: &str = "app-dialogs://changed";

/// What a dialog says. The page's `lib/tauri.ts` (`AppDialogKind`) mirrors this shape; the words
/// for each kind are in the web dictionary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Kind {
    /// A newer version exists: `Later` / `Update Now`. `chats` is how many conversations an update
    /// now would interrupt and resume (§67).
    UpdateAvailable {
        new_version: String,
        current_version: String,
        chats: usize,
    },
    /// `Check for Updates…` found nothing newer.
    UpToDate { current_version: String },
    /// `Check for Updates…` failed; `error` is the updater's message.
    UpdateCheckFailed { error: String },
    /// The download or the install failed.
    UpdateFailed { error: String },
    /// This copy does not run from an `.app`, so it cannot replace itself.
    UpdateNotABundle,
    /// `Open at Login` could not be switched (`enable`: it was being turned on).
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    OpenAtLoginFailed { enable: bool, error: String },
}

impl Kind {
    /// The buttons the page may answer with (the web's `AppDialog` offers exactly these).
    fn buttons(&self) -> &'static [&'static str] {
        match self {
            Kind::UpdateAvailable { .. } => &["later", "update"],
            _ => &["ok"],
        }
    }
}

/// What the user chose.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    /// The only button of a notice.
    Ok,
    Later,
    Update,
}

impl Answer {
    fn from_button(button: &str) -> Option<Answer> {
        match button {
            "ok" => Some(Answer::Ok),
            "later" => Some(Answer::Later),
            "update" => Some(Answer::Update),
            _ => None,
        }
    }
}

/// One entry of the queue, as the page receives it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Item {
    pub id: u64,
    #[serde(flatten)]
    pub kind: Kind,
}

struct Pending {
    /// The window that shows it.
    slot: Slot,
    item: Item,
    reply: oneshot::Sender<Answer>,
}

#[derive(Default)]
struct Inner {
    next_id: u64,
    queue: Vec<Pending>,
}

/// Managed state: the dialogs waiting to be shown or answered, oldest first.
#[derive(Default)]
pub struct AppDialogs(Mutex<Inner>);

impl AppDialogs {
    /// Queues a dialog; the receiver gets the answer.
    fn push(&self, slot: Slot, kind: Kind) -> oneshot::Receiver<Answer> {
        let (reply, rx) = oneshot::channel();
        let mut inner = self.0.lock().unwrap();
        inner.next_id += 1;
        let item = Item {
            id: inner.next_id,
            kind,
        };
        inner.queue.push(Pending { slot, item, reply });
        rx
    }

    /// The entries of window `slot`, oldest first.
    pub fn list(&self, slot: Slot) -> Vec<Item> {
        let inner = self.0.lock().unwrap();
        inner
            .queue
            .iter()
            .filter(|p| p.slot == slot)
            .map(|p| p.item.clone())
            .collect()
    }

    /// Gives the entries of `from` to `to` (the window of `from` is gone). Whether there were any.
    pub fn reassign(&self, from: Slot, to: Slot) -> bool {
        let mut inner = self.0.lock().unwrap();
        let mut moved = false;
        for p in inner.queue.iter_mut().filter(|p| p.slot == from) {
            p.slot = to;
            moved = true;
        }
        moved
    }

    /// Answers dialog `id` with `button`: the window it belonged to. An unknown id (answered already, or
    /// from a page that has not caught up) or a button the dialog does not have is ignored: `None`.
    pub fn answer(&self, id: u64, button: &str) -> Option<Slot> {
        let mut inner = self.0.lock().unwrap();
        let index = inner.queue.iter().position(|p| p.item.id == id)?;
        if !inner.queue[index].item.kind.buttons().contains(&button) {
            return None;
        }
        let answer = Answer::from_button(button)?;
        let pending = inner.queue.remove(index);
        // The asker may have stopped waiting (the menu does not wait); nothing to tell then.
        let _ = pending.reply.send(answer);
        Some(pending.slot)
    }
}

/// The page's start-up and per-event read of its window's entries of the queue (the calling window's: with two windows
/// each shows its own).
#[tauri::command]
pub fn get_app_dialogs(state: State<'_, AppDialogs>, window: WebviewWindow) -> Vec<Item> {
    match Slot::from_label(window.label()) {
        Some(slot) => state.list(slot),
        None => Vec::new(),
    }
}

/// The page's answer: `id` of the dialog and the `button` chosen (`ok`, or `later` / `update`). `false` when
/// it was ignored (an unknown id, or a button the dialog does not have): the page reads the queue again.
#[tauri::command]
pub fn answer_app_dialog(
    app: AppHandle,
    state: State<'_, AppDialogs>,
    id: u64,
    button: String,
) -> bool {
    let owner = state.answer(id, &button);
    match owner {
        Some(slot) => notify_changed(&app, slot),
        None => {
            tracing::debug!(id, %button, "ignoring an answer to an app dialog that is gone or has no such button");
        }
    }
    owner.is_some()
}

/// Tells window `slot` its entries changed. A failure is logged: the page also reads them when it
/// loads, so the dialog is not lost.
fn notify_changed(app: &AppHandle, slot: Slot) {
    if let Err(e) = app.emit_to(slot.label(), CHANGED_EVENT, ()) {
        tracing::warn!(error = %e, "failed to tell the window about the app dialogs");
    }
}

/// Brings the window to the front only when nobody can see it: hidden (closing only hides it, §17「終了」)
/// or minimized. A dialog nobody sees would hold the update (or the menu's report) forever; a window that
/// is already on screen is left alone, so a dialog never takes the focus from another app (docs/design.md §48).
fn bring_to_front(app: &AppHandle, slot: Slot) {
    let handle = app.clone();
    let scheduled = app.run_on_main_thread(move || {
        // Not there yet (before the window is built): nothing to show; the page reads its entries when it loads.
        let Some(window) = crate::windows::window_of(&handle, slot) else {
            return;
        };
        let on_screen =
            window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false);
        if !on_screen {
            crate::reveal_window_now(&handle, slot, true);
        }
    });
    if let Err(e) = scheduled {
        tracing::warn!(error = %e, "failed to schedule bringing the window forward for a dialog");
    }
}

/// Queues `kind`, brings the window forward and tells it. The receiver resolves when the dialog is
/// answered; drop it when there is nothing to wait for. Without the managed state (never in the
/// app) the receiver resolves to an error at once.
pub fn show(app: &AppHandle, kind: Kind) -> oneshot::Receiver<Answer> {
    let Some(state) = app.try_state::<AppDialogs>() else {
        tracing::warn!("app dialogs are not available; dropping a dialog");
        return oneshot::channel().1;
    };
    // The window with the focus (else the one that had it last); before any window exists, `main`, the one made first.
    let slot = crate::windows::target_slot(app).unwrap_or(Slot::Main);
    let rx = state.push(slot, kind);
    // The window was closed between choosing it and queueing (its `Destroyed` moved the entries already): this entry
    // would be read by no one, and the question waits for an answer forever.
    if !crate::windows::open_slots(app).contains(&slot) {
        let other = slot.other();
        if state.reassign(slot, other) {
            bring_to_front(app, other);
            notify_changed(app, other);
        }
        return rx;
    }
    bring_to_front(app, slot);
    notify_changed(app, slot);
    rx
}

/// The window `from` was closed (with another one staying): its entries go to `to`, which is told, and brought forward when
/// nobody can see it, as for a new entry.
pub fn reassign(app: &AppHandle, from: Slot, to: Slot) {
    let Some(state) = app.try_state::<AppDialogs>() else {
        return;
    };
    if state.reassign(from, to) {
        bring_to_front(app, to);
        notify_changed(app, to);
    }
}

/// The update question. `true` for `Update Now`; `Later` and every way of closing it are `false`
/// (the caller puts the version off). There is no way out without an answer.
pub async fn ask_update(
    app: &AppHandle,
    new_version: &str,
    current_version: &str,
    chats: usize,
) -> bool {
    let rx = show(
        app,
        Kind::UpdateAvailable {
            new_version: new_version.to_string(),
            current_version: current_version.to_string(),
            chats,
        },
    );
    wants_update(rx.await)
}

/// Whether the update question was answered `Update Now`. `Later` and a vanished asker are no.
fn wants_update(answer: Result<Answer, oneshot::error::RecvError>) -> bool {
    matches!(answer, Ok(Answer::Update))
}

/// A one-button notice; returns once it is dismissed.
pub async fn notify(app: &AppHandle, kind: Kind) {
    let _ = show(app, kind).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn failed(error: &str) -> Kind {
        Kind::UpdateFailed {
            error: error.to_string(),
        }
    }

    fn available() -> Kind {
        Kind::UpdateAvailable {
            new_version: "0.2.0".into(),
            current_version: "0.1.0".into(),
            chats: 2,
        }
    }

    #[test]
    fn the_queue_keeps_the_order_and_numbers_each_entry() {
        let state = AppDialogs::default();
        let _a = state.push(Slot::Main, failed("a"));
        let _b = state.push(Slot::Main, failed("b"));
        let ids: Vec<u64> = state.list(Slot::Main).iter().map(|i| i.id).collect();
        assert_eq!(ids.len(), 2);
        assert!(ids[0] < ids[1]);
        assert_eq!(state.list(Slot::Main)[0].kind, failed("a"));
    }

    #[test]
    fn an_answer_removes_the_entry_and_reaches_the_asker() {
        let state = AppDialogs::default();
        let mut rx = state.push(Slot::Main, failed("a"));
        let id = state.list(Slot::Main)[0].id;
        assert!(state.answer(id, "ok").is_some());
        assert!(state.list(Slot::Main).is_empty());
        assert_eq!(rx.try_recv().unwrap(), Answer::Ok);
    }

    #[test]
    fn the_update_question_answers_later_or_update() {
        let state = AppDialogs::default();
        let mut later = state.push(Slot::Main, available());
        let id = state.list(Slot::Main)[0].id;
        assert!(state.answer(id, "later").is_some());
        assert_eq!(later.try_recv().unwrap(), Answer::Later);

        let mut update = state.push(Slot::Main, available());
        let id = state.list(Slot::Main)[0].id;
        assert!(state.answer(id, "update").is_some());
        assert_eq!(update.try_recv().unwrap(), Answer::Update);
    }

    #[test]
    fn an_answer_for_another_id_or_a_missing_button_is_ignored() {
        let state = AppDialogs::default();
        let mut rx = state.push(Slot::Main, available());
        let id = state.list(Slot::Main)[0].id;
        assert!(state.answer(id + 100, "later").is_none());
        // `ok` is the notices' button; `update` is not a notice's.
        assert!(state.answer(id, "ok").is_none());
        assert!(state.answer(id, "nonsense").is_none());
        assert_eq!(state.list(Slot::Main).len(), 1);
        assert!(rx.try_recv().is_err());

        let state = AppDialogs::default();
        let _rx = state.push(Slot::Main, failed("a"));
        let id = state.list(Slot::Main)[0].id;
        assert!(state.answer(id, "update").is_none());
        assert!(state.answer(id, "later").is_none());
        assert_eq!(state.list(Slot::Main).len(), 1);
    }

    #[test]
    fn a_window_lists_only_its_own_entries() {
        let state = AppDialogs::default();
        let _a = state.push(Slot::Main, failed("a"));
        let _b = state.push(Slot::Second, failed("b"));
        let _c = state.push(Slot::Main, failed("c"));
        let kinds = |slot| {
            state
                .list(slot)
                .into_iter()
                .map(|i| i.kind)
                .collect::<Vec<_>>()
        };
        assert_eq!(kinds(Slot::Main), vec![failed("a"), failed("c")]);
        assert_eq!(kinds(Slot::Second), vec![failed("b")]);
    }

    #[test]
    fn an_answer_names_the_window_the_entry_belonged_to() {
        let state = AppDialogs::default();
        let _b = state.push(Slot::Second, failed("b"));
        let id = state.list(Slot::Second)[0].id;
        assert_eq!(state.answer(id, "ok"), Some(Slot::Second));
    }

    #[test]
    fn the_entries_of_a_closed_window_go_to_the_one_that_stays_in_order() {
        let state = AppDialogs::default();
        let _a = state.push(Slot::Main, failed("a"));
        let _b = state.push(Slot::Second, failed("b"));
        let _c = state.push(Slot::Second, failed("c"));
        assert!(state.reassign(Slot::Second, Slot::Main));
        let kinds: Vec<Kind> = state.list(Slot::Main).into_iter().map(|i| i.kind).collect();
        assert_eq!(kinds, vec![failed("a"), failed("b"), failed("c")]);
        assert!(state.list(Slot::Second).is_empty());
        assert!(!state.reassign(Slot::Second, Slot::Main));
    }

    #[test]
    fn only_update_now_starts_the_update() {
        assert!(wants_update(Ok(Answer::Update)));
        assert!(!wants_update(Ok(Answer::Later)));
        assert!(!wants_update(Ok(Answer::Ok)));
        let (tx, rx) = oneshot::channel::<Answer>();
        drop(tx);
        assert!(!wants_update(rx.blocking_recv()));
    }

    #[test]
    fn an_entry_is_answered_once() {
        let state = AppDialogs::default();
        let _rx = state.push(Slot::Main, failed("a"));
        let id = state.list(Slot::Main)[0].id;
        assert!(state.answer(id, "ok").is_some());
        assert!(state.answer(id, "ok").is_none());
    }

    #[test]
    fn answering_one_leaves_the_others_and_works_when_nobody_waits() {
        let state = AppDialogs::default();
        drop(state.push(Slot::Main, failed("a")));
        let _b = state.push(Slot::Main, failed("b"));
        let first = state.list(Slot::Main)[0].id;
        assert!(state.answer(first, "ok").is_some());
        let rest = state.list(Slot::Main);
        assert_eq!(rest.len(), 1);
        assert_eq!(rest[0].kind, failed("b"));
    }

    #[test]
    fn items_serialize_flat_with_camel_case_fields() {
        let json = |kind| serde_json::to_value(Item { id: 7, kind }).unwrap();
        assert_eq!(
            json(available()),
            serde_json::json!({
                "id": 7, "kind": "updateAvailable",
                "newVersion": "0.2.0", "currentVersion": "0.1.0", "chats": 2
            })
        );
        assert_eq!(
            json(Kind::UpdateNotABundle),
            serde_json::json!({ "id": 7, "kind": "updateNotABundle" })
        );
        assert_eq!(
            json(Kind::OpenAtLoginFailed {
                enable: true,
                error: "no".into()
            }),
            serde_json::json!({ "id": 7, "kind": "openAtLoginFailed", "enable": true, "error": "no" })
        );
        assert_eq!(
            json(Kind::UpToDate {
                current_version: "0.1.0".into()
            }),
            serde_json::json!({ "id": 7, "kind": "upToDate", "currentVersion": "0.1.0" })
        );
    }
}
