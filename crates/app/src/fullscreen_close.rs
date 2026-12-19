//! Closing a full-screen window (docs/design.md §17 「ウィンドウを閉じても終わらない」, Issue #1098).
//! Closing hides the window (`orderOut`), but hiding it while it is still full screen leaves
//! its Space black, and hiding it in the middle of the exit animation does not hide it at all
//! (AppKit shows it again when the animation ends). So a close in full screen first leaves full
//! screen, and the hide waits for `NSWindowDidExitFullScreenNotification`. tao reports the end
//! of the exit through no event of its own (`is_fullscreen()` is already false when the exit is
//! only requested, and both `windowDidResize` and `windowDidExitFullScreen` become `Resized`),
//! so the notification is observed directly. The hide never waits for a time: the only timer
//! is [`EXIT_STALE_AFTER`], which discards an exit mark that no `didExit` ever ended.

use std::collections::{BTreeMap, BTreeSet};
use std::ptr::NonNull;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_app_kit::NSWindowDidExitFullScreenNotification;
use objc2_foundation::{NSNotification, NSNotificationCenter, NSObjectProtocol, NSOperationQueue};
use tauri::{AppHandle, Manager, WebviewWindow};

/// An exit from full screen that was requested and has not ended yet. During its animation a
/// hide does not take effect (AppKit shows the window again when the exit ends).
#[derive(Clone, Copy)]
struct Exit {
    /// When the exit was requested.
    since: Instant,
    /// The window is to be hidden when the exit ends. A reveal clears it (§17).
    hide: bool,
}

/// The exit under way of each window (by label: the state is per window, docs/design.md §89), if
/// any. Every user (the close in tao's event loop, the reveal, and the notification's block on
/// the main queue) runs on the main thread; the lock is only for `static`.
static EXIT: Mutex<BTreeMap<String, Exit>> = Mutex::new(BTreeMap::new());
/// The labels whose observer is installed. Without it nothing would end the wait, so a close
/// hides at once.
static OBSERVING: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

type ObserverToken = Retained<ProtocolObject<dyn NSObjectProtocol>>;

thread_local! {
    /// The observer tokens by window label. The tokens are not `Send`, and every user (the
    /// observation after a window is built, and its `Destroyed`) runs on the main thread.
    static TOKENS: std::cell::RefCell<BTreeMap<String, ObserverToken>> =
        const { std::cell::RefCell::new(BTreeMap::new()) };
}

/// How long an exit request is believed. The animation takes about 0.56 s. This is a safety net
/// only, never a wait for the hide: `windowDidFailToEnterFullScreen:` (a close during the
/// entering animation, which then fails; tao drops the carried-over exit, so no `didExit`) is a
/// delegate method with no notification, so nothing here can see it. Without the net the mark
/// would stay, the window could never be closed again, and a later `didExit` (the user leaving
/// full screen on their own) would hide it.
const EXIT_STALE_AFTER: Duration = Duration::from_secs(2);

/// Whether an exit requested `elapsed` ago is no longer believed.
fn is_stale(elapsed: Duration) -> bool {
    elapsed > EXIT_STALE_AFTER
}

/// The exit mark if it is still believed (a stale one is dropped from the state).
fn fresh(exit: &mut Option<Exit>) -> Option<Exit> {
    if exit.is_some_and(|e| is_stale(e.since.elapsed())) {
        *exit = None;
    }
    *exit
}

/// What a close request does.
#[derive(Debug, PartialEq, Eq)]
enum CloseAction {
    /// Nothing: the pending hide takes effect by itself.
    Ignore,
    /// An exit is under way and its hide was cancelled: want it again (a hide now would not
    /// take effect).
    RearmHide,
    /// Hide now.
    Hide,
    /// Leave full screen and hide when the exit has finished.
    ExitFullScreenThenHide,
}

/// `exit_hide` is the `hide` of a believed exit (`None`: no exit). It is checked before
/// `is_fullscreen`: once the exit is requested `is_fullscreen()` is already false.
fn decide(exit_hide: Option<bool>, is_fullscreen: bool, observing: bool) -> CloseAction {
    match exit_hide {
        Some(true) => CloseAction::Ignore,
        Some(false) => CloseAction::RearmHide,
        None if is_fullscreen && observing => CloseAction::ExitFullScreenThenHide,
        None => CloseAction::Hide,
    }
}

/// `CloseRequested` of a window (after `prevent_close`): hides the window, going through the exit
/// from full screen first when needed.
pub fn on_close_requested(window: &tauri::Window) {
    let label = window.label().to_string();
    let is_fullscreen = window.is_fullscreen().unwrap_or(false);
    let observing = OBSERVING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(&label);
    let action = {
        let mut exits = EXIT.lock().unwrap_or_else(|e| e.into_inner());
        let mut exit = exits.get(&label).copied();
        let action = decide(fresh(&mut exit).map(|e| e.hide), is_fullscreen, observing);
        match action {
            CloseAction::RearmHide => {
                if let Some(e) = exit.as_mut() {
                    e.hide = true;
                }
            }
            CloseAction::ExitFullScreenThenHide => {
                exit = Some(Exit {
                    since: Instant::now(),
                    hide: true,
                });
            }
            CloseAction::Ignore | CloseAction::Hide => {}
        }
        match exit {
            Some(e) => exits.insert(label.clone(), e),
            None => exits.remove(&label),
        };
        action
    };
    match action {
        CloseAction::Ignore | CloseAction::RearmHide => {}
        CloseAction::Hide => {
            let _ = window.hide();
        }
        CloseAction::ExitFullScreenThenHide => {
            if window.set_fullscreen(false).is_err() {
                // Only an error tao reports is caught here; a request it silently ignores
                // (simple fullscreen, which this app does not use) is not.
                EXIT.lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&label);
                let _ = window.hide();
            }
        }
    }
}

/// Cancels the waiting hide of the window `label`: it is being shown again (the reveal of §17).
pub fn cancel_pending_hide(label: &str) {
    if let Some(e) = EXIT
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_mut(label)
    {
        e.hide = false;
    }
}

/// Forgets the window `label` (it was destroyed): its exit mark must not meet a later window of
/// the same slot, and its observer is removed. Main thread.
pub fn forget(label: &str) {
    if let Some(token) = TOKENS.with(|t| t.borrow_mut().remove(label)) {
        // SAFETY: `token` is the object `addObserverForName:…` returned for this center.
        unsafe {
            NSNotificationCenter::defaultCenter().removeObserver(
                &*(&*token as *const ProtocolObject<dyn NSObjectProtocol>
                    as *const objc2::runtime::AnyObject),
            )
        };
    }
    EXIT.lock().unwrap_or_else(|e| e.into_inner()).remove(label);
    OBSERVING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(label);
}

/// Observes the end of the exit from full screen of `window`, until it is destroyed. Main
/// thread, after the window exists. Marks the label in [`OBSERVING`] only when the observer is in.
pub fn observe_exit(window: &WebviewWindow) {
    let ns_window = match window.ns_window() {
        Ok(ptr) if !ptr.is_null() => ptr,
        _ => {
            tracing::warn!("no NSWindow to observe the exit from full screen");
            return;
        }
    };
    let app: AppHandle = window.app_handle().clone();
    let label = window.label().to_string();
    let handler_label = label.clone();
    let handler = RcBlock::new(move |_: NonNull<NSNotification>| {
        // Queue: the main queue, so this runs on the main thread. A stale mark (the user left
        // full screen on their own long after a failed entry) must not hide the window.
        let exit = {
            let mut exits = EXIT.lock().unwrap_or_else(|e| e.into_inner());
            let mut exit = exits.remove(&handler_label);
            fresh(&mut exit);
            exit
        };
        if exit.is_some_and(|e| e.hide)
            && let Some(window) = app.get_webview_window(&handler_label)
        {
            let _ = window.hide();
        }
    });
    // SAFETY: `ns_window` is the live NSWindow of the window (the caller is on the main thread
    // right after it was built); it is only used as the notification's sender (an identity
    // filter). The center copies the block, so dropping `handler` here is fine. The block is
    // delivered on the main queue and captures only an `AppHandle` (`Send + Sync`); the state
    // it touches is `static`.
    let token = unsafe {
        let center = NSNotificationCenter::defaultCenter();
        let sender = &*(ns_window as *const objc2::runtime::AnyObject);
        center.addObserverForName_object_queue_usingBlock(
            Some(NSWindowDidExitFullScreenNotification),
            Some(sender),
            Some(&NSOperationQueue::mainQueue()),
            &handler,
        )
    };
    // The observer lives until `forget` (the window's `Destroyed`) removes it, or the app ends.
    // A token of an earlier window of this label (not forgotten) is removed first.
    let old = TOKENS.with(|t| t.borrow_mut().insert(label.clone(), token));
    if let Some(old) = old {
        // SAFETY: as in `forget`.
        unsafe {
            NSNotificationCenter::defaultCenter().removeObserver(
                &*(&*old as *const ProtocolObject<dyn NSObjectProtocol>
                    as *const objc2::runtime::AnyObject),
            )
        };
    }
    OBSERVING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(label);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn staleness_starts_after_two_seconds() {
        assert!(!is_stale(Duration::ZERO));
        assert!(!is_stale(Duration::from_secs(2)));
        assert!(is_stale(Duration::from_millis(2001)));
    }

    #[test]
    fn an_exit_under_way_is_never_hidden_into_and_a_cancelled_hide_is_rearmed() {
        // While exiting, `is_fullscreen()` is already false; the mark decides.
        assert_eq!(decide(Some(true), false, true), CloseAction::Ignore);
        assert_eq!(decide(Some(false), false, true), CloseAction::RearmHide);
        assert_eq!(decide(Some(false), true, true), CloseAction::RearmHide);
    }

    #[test]
    fn full_screen_exits_first_and_a_normal_window_hides() {
        assert_eq!(
            decide(None, true, true),
            CloseAction::ExitFullScreenThenHide
        );
        assert_eq!(decide(None, false, true), CloseAction::Hide);
    }

    #[test]
    fn without_the_observer_a_close_hides_at_once() {
        assert_eq!(decide(None, true, false), CloseAction::Hide);
    }

    #[test]
    fn a_stale_exit_is_dropped_before_deciding() {
        let old = Instant::now() - Duration::from_secs(3);
        let mut exit = Some(Exit {
            since: old,
            hide: true,
        });
        assert!(fresh(&mut exit).is_none());
        assert!(exit.is_none());
        let mut exit = Some(Exit {
            since: Instant::now(),
            hide: false,
        });
        assert_eq!(fresh(&mut exit).map(|e| e.hide), Some(false));
        assert!(exit.is_some());
    }
}
