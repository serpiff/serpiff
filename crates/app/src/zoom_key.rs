//! ⌘= zooms in too (docs/design.md §57 「操作」). The `Zoom In` item's key equivalent is the
//! logical "+" with ⌘ (what Safari shows), which AppKit matches against the typed character:
//! ⌘⇧; on a JIS keyboard and ⌘⇧= on a US one type "+". The US layout's plain ⌘= types "=", so
//! no menu item matches it; Safari and Chrome keep a hidden item for it, and muda cannot make
//! one. This local event monitor takes that one key before AppKit dispatches it (and so before
//! the menu or the page sees it) and zooms in, the same as the menu item.

use std::ptr::NonNull;

use block2::RcBlock;
use objc2::MainThreadMarker;
use objc2_app_kit::{NSApplication, NSEvent, NSEventMask, NSEventModifierFlags};
use objc2_foundation::NSString;
use tauri::AppHandle;

use crate::menu;

/// Whether a key-down with these modifiers and this `charactersIgnoringModifiers` is the plain
/// ⌘= (no Shift, Option or Control). Caps Lock, the numeric pad and the function-key flags are
/// not chosen modifiers and do not matter.
fn is_command_equal(flags: NSEventModifierFlags, characters: &str) -> bool {
    let chosen = flags
        & NSEventModifierFlags::DeviceIndependentFlagsMask.difference(
            NSEventModifierFlags::CapsLock
                | NSEventModifierFlags::NumericPad
                | NSEventModifierFlags::Function,
        );
    chosen == NSEventModifierFlags::Command && characters == "="
}

/// Rewrites the `Zoom In` item's key equivalent from the placeholder `=` with ⇧⌘ to the logical
/// "+" with ⌘, so that the menu shows ⌘+ and AppKit matches the character "+" (⌘⇧; on a JIS
/// keyboard, ⌘⇧= on a US one). muda only writes the key equivalent when it builds the item and
/// when the accelerator is set, never on `set_text`, so the change stays. The item is found by
/// its placeholder key equivalent among the items directly under the top-level menus (so not inside
/// the Services menu). Returns whether it was found (when
/// not, the placeholder stays). Main thread, after the menu is set.
pub fn show_plus_on_zoom_in(mtm: MainThreadMarker) -> bool {
    let app = NSApplication::sharedApplication(mtm);
    let Some(main) = app.mainMenu() else {
        return false;
    };
    // Only the items directly under the top-level menus: the placeholder is `View`'s own item.
    // The Services submenu is one level deeper (under an item of the app menu), so it is not
    // looked at: its items can be given any shortcut by the user.
    for index in 0..main.numberOfItems() {
        let Some(submenu) = main.itemAtIndex(index).and_then(|item| item.submenu()) else {
            continue;
        };
        for index in 0..submenu.numberOfItems() {
            let Some(item) = submenu.itemAtIndex(index) else {
                continue;
            };
            if is_placeholder(
                &item.keyEquivalent().to_string(),
                item.keyEquivalentModifierMask(),
            ) {
                item.setKeyEquivalent(&NSString::from_str("+"));
                item.setKeyEquivalentModifierMask(NSEventModifierFlags::Command);
                return true;
            }
        }
    }
    false
}

/// Whether a key equivalent is `Zoom In`'s placeholder: `=` with exactly ⇧⌘ (what the physical
/// `CmdOrCtrl+Shift+Equal` becomes in AppKit).
fn is_placeholder(key_equivalent: &str, mask: NSEventModifierFlags) -> bool {
    key_equivalent == "=" && mask == (NSEventModifierFlags::Command | NSEventModifierFlags::Shift)
}

/// Starts the monitor for the rest of the process. Main thread (`setup`).
pub fn install(app: &AppHandle) {
    let app = app.clone();
    let handler = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        // SAFETY: AppKit passes a live event for the duration of the call.
        let ev = unsafe { event.as_ref() };
        let characters = ev
            .charactersIgnoringModifiers()
            .map(|s| s.to_string())
            .unwrap_or_default();
        // Not while a modal (an alert, a file dialog) is up: the menu's key equivalents are
        // dead then, and this key must not zoom the page behind it either.
        let modal = MainThreadMarker::new().is_some_and(|mtm| {
            NSApplication::sharedApplication(mtm)
                .modalWindow()
                .is_some()
        });
        if !modal && is_command_equal(ev.modifierFlags(), &characters) {
            menu::zoom_in_by_key(&app);
            // Swallowed: nothing else should see the key.
            return std::ptr::null_mut();
        }
        event.as_ptr()
    });
    // SAFETY: the block returns the event it was given or null, as the API requires.
    let token = unsafe {
        NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &handler)
    };
    // AppKit retains the block. The monitor lives until `removeMonitor:`, which is never called;
    // the token is leaked on purpose so that nothing can drop it.
    match token {
        Some(token) => std::mem::forget(token),
        None => tracing::warn!("failed to install the key monitor for ⌘="),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CMD: NSEventModifierFlags = NSEventModifierFlags::Command;

    #[test]
    fn plain_command_equal_matches() {
        assert!(is_command_equal(CMD, "="));
        // The device-independent mask is applied by the event; device bits (e.g. the left
        // command key's) are outside it.
        assert!(is_command_equal(
            CMD | NSEventModifierFlags::CapsLock | NSEventModifierFlags::NumericPad,
            "="
        ));
    }

    #[test]
    fn the_placeholder_accelerator_is_what_the_rewrite_looks_for() {
        use muda::accelerator::{Accelerator, Code, Modifiers};
        let accelerator: Accelerator = crate::menu::ZOOM_IN_PLACEHOLDER_ACCELERATOR
            .parse()
            .expect("parses");
        // The key equivalent muda writes for `Code::Equal` is "=" and the modifiers become
        // Command and Shift.
        assert_eq!(accelerator.key(), Code::Equal);
        assert_eq!(
            accelerator,
            Accelerator::new(Modifiers::META | Modifiers::SHIFT, Code::Equal)
        );
        assert!(is_placeholder("=", CMD | NSEventModifierFlags::Shift));
        assert!(!is_placeholder("=", CMD));
        assert!(!is_placeholder("+", CMD));
        assert!(!is_placeholder(
            "=",
            CMD | NSEventModifierFlags::Shift | NSEventModifierFlags::Option
        ));
    }

    #[test]
    fn other_chords_do_not_match() {
        // ⌘⇧= types "+" on a US keyboard: the menu item's, not this monitor's.
        assert!(!is_command_equal(CMD | NSEventModifierFlags::Shift, "+"));
        // ⌘⇧- on a JIS keyboard types "=" with Shift: that is not zoom.
        assert!(!is_command_equal(CMD | NSEventModifierFlags::Shift, "="));
        assert!(!is_command_equal(CMD | NSEventModifierFlags::Option, "="));
        assert!(!is_command_equal(CMD | NSEventModifierFlags::Control, "="));
        assert!(!is_command_equal(NSEventModifierFlags::empty(), "="));
        assert!(!is_command_equal(CMD, "-"));
        assert!(!is_command_equal(CMD, "=="));
    }
}
