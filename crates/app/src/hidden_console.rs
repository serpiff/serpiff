//! Gives the (windowless, `windows_subsystem = "windows"`) app a console of
//! its own that has no window, so every `git` / `gh` / `gopls` it spawns —
//! and everything *they* spawn — inherits that invisible console. See
//! `serpiff_lsp::process`'s doc for the whole story (Issue #67); this is
//! the "give the parent a console" half of it.
//!
//! `AllocConsoleWithOptions` with `ALLOC_CONSOLE_MODE_NO_WINDOW` is exactly
//! that, but it only exists on Windows 11 24H2 (build 26100) and later, so
//! it is looked up at runtime rather than linked: on an older Windows the
//! lookup fails, nothing is allocated, and `serpiff_lsp::process` falls
//! back to `CREATE_NO_WINDOW` per child. Plain `AllocConsole` is not a
//! fallback: with Windows Terminal as the default console host it opens a
//! real Terminal window that `ShowWindow` can't reliably hide.
//!
//! Called first thing in `main`, before tauri or logging exist, since the
//! Setup probes run within moments of startup. It does not touch the
//! standard handles the process already has (a `cargo run` debug build
//! keeps writing to its terminal), and with none set (launched from
//! Explorer) stderr goes to the invisible screen buffer — cheap, never
//! blocking.

use std::ffi::c_void;

/// `ALLOC_CONSOLE_OPTIONS.mode`: allocate a console session without a
/// window (`ALLOC_CONSOLE_MODE_NO_WINDOW`).
const ALLOC_CONSOLE_MODE_NO_WINDOW: u32 = 2;

/// `ALLOC_CONSOLE_OPTIONS` (WinCon.h): `mode`, `useShowWindow`, `showWindow`.
#[repr(C)]
struct AllocConsoleOptions {
    mode: u32,
    use_show_window: i32,
    show_window: u16,
}

type AllocConsoleWithOptionsFn =
    unsafe extern "system" fn(*const AllocConsoleOptions, *mut u32) -> i32;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetModuleHandleW(module_name: *const u16) -> *mut c_void;
    fn GetProcAddress(module: *mut c_void, proc_name: *const u8) -> *mut c_void;
}

/// What [`allocate`] found — logged by `setup` once logging exists, so
/// `app.log` says which case this launch was.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// `AllocConsoleWithOptions` isn't there (Windows before 11 24H2).
    Unavailable,
    /// The call failed, or reported `ALLOC_CONSOLE_RESULT_NO_CONSOLE`.
    Failed,
    /// A new, windowless console was created — the release-build case.
    NewHidden,
    /// The process already had a console (a debug build run from a
    /// terminal, say) and simply stays attached to it.
    Existing,
}

/// Allocates the hidden console, or reports why not.
pub fn allocate() -> Outcome {
    let kernel32: Vec<u16> = "kernel32.dll\0".encode_utf16().collect();
    // SAFETY: both strings are NUL-terminated; `GetModuleHandleW` for
    // kernel32 never fails in a process that is running at all (it is
    // always loaded and never unloaded, so no reference count is needed),
    // and a null return from either call is checked before use.
    let alloc = unsafe {
        let module = GetModuleHandleW(kernel32.as_ptr());
        if module.is_null() {
            return Outcome::Unavailable;
        }
        let symbol = GetProcAddress(module, c"AllocConsoleWithOptions".as_ptr().cast());
        if symbol.is_null() {
            return Outcome::Unavailable;
        }
        std::mem::transmute::<*mut c_void, AllocConsoleWithOptionsFn>(symbol)
    };

    let options = AllocConsoleOptions {
        mode: ALLOC_CONSOLE_MODE_NO_WINDOW,
        use_show_window: 0,
        show_window: 0,
    };
    let mut result: u32 = 0;
    // SAFETY: `options` and `result` outlive the call; the function pointer
    // was resolved from kernel32 by name and matches the documented
    // signature (`HRESULT (PALLOC_CONSOLE_OPTIONS, PALLOC_CONSOLE_RESULT)`).
    let hresult = unsafe { alloc(&options, &mut result) };
    if hresult < 0 {
        return Outcome::Failed;
    }
    // `ALLOC_CONSOLE_RESULT_*`: 0 = NO_CONSOLE, 1 = NEW_CONSOLE,
    // 2 = EXISTING_CONSOLE (a success, per the docs — unlike `AllocConsole`,
    // which errors when already attached).
    match result {
        1 => Outcome::NewHidden,
        2 => Outcome::Existing,
        _ => Outcome::Failed,
    }
}
