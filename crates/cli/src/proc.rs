//! Process-level helpers: whether a pid is alive, starting the app this `serp`
//! belongs to, and bringing the app's window to the front.

use std::path::{Path, PathBuf};

use serpiff_core::server_file::ServerFile;
#[cfg(any(unix, windows))]
use serpiff_i18n::Message;

/// Whether a process with this pid exists (`kill(pid, 0)` on Unix).
#[cfg(unix)]
pub fn pid_alive(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    // SAFETY: signal 0 only checks for the process's existence.
    let r = unsafe { libc::kill(pid as i32, 0) };
    // EPERM: it exists but belongs to someone else.
    r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Whether a process with this pid exists and has not exited.
#[cfg(windows)]
pub fn pid_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    const STILL_ACTIVE: u32 = 259;
    // SAFETY: plain Win32 calls; the handle is closed before returning.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        ok != 0 && code == STILL_ACTIVE
    }
}

/// Windows: lets the app's process take the foreground. Called BEFORE
/// `POST /api/open-requests` / `/api/cli-errors` (docs/design.md §30
/// "前面に出す"); a no-op elsewhere.
pub fn allow_set_foreground(server: &ServerFile) {
    #[cfg(windows)]
    {
        // SAFETY: plain Win32 call. A failure (the process is gone, or we may
        // not grant the right) only means the window is not raised.
        unsafe {
            windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(server.pid);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = server;
    }
}

/// The app's executable next to `serp.exe` (`mainBinaryName` in
/// `crates/app/tauri.conf.json`, the same as the Cargo binary name;
/// design.md §17, "実行ファイルの名前").
const WINDOWS_APP_EXE: &str = "serpiff.exe";

/// What to run to start the app this `serp` was shipped with
/// (docs/design.md §30 "動いていなければ起動する").
#[derive(Debug, PartialEq, Eq)]
pub enum Launch {
    /// macOS: `open <X>.app`.
    MacBundle(PathBuf),
    /// Windows: the app's exe, detached from this console.
    WindowsExe(PathBuf),
}

/// Why no app is started.
#[derive(Debug, PartialEq, Eq)]
pub enum NoLaunch {
    /// `SERPIFF_NO_AUTOSTART=1`.
    Disabled,
    /// `serp` is not inside an installed app.
    OutsideApp,
}

/// Decides what to start from `serp`'s own (already canonicalized) path;
/// `None` outside a shipped app (a bare `target/debug/serp`, say), so a
/// different copy is never started. Pure apart from `exists`.
///
/// Windows: `serp.exe` and `serpiff.exe` also sit side by side in
/// `target\debug` / `target\release`, so the installer's `uninstall.exe`
/// (`WriteUninstaller "$INSTDIR\uninstall.exe"` in Tauri's NSIS template) must
/// be there too.
pub fn launch_target(exe: &Path, windows: bool, exists: &dyn Fn(&Path) -> bool) -> Option<Launch> {
    if windows {
        let is_serp = exe
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("serp.exe"));
        let app = exe.with_file_name(WINDOWS_APP_EXE);
        let installed = is_serp && exists(&app) && exists(&exe.with_file_name("uninstall.exe"));
        installed.then_some(Launch::WindowsExe(app))
    } else {
        app_bundle_of(exe).map(Launch::MacBundle)
    }
}

/// [`launch_target`] for the running `serp`. `SERPIFF_NO_AUTOSTART=1` turns
/// it off (a safety net, and for the integration tests).
pub fn launch_target_of_current_exe() -> Result<Launch, NoLaunch> {
    if std::env::var_os("SERPIFF_NO_AUTOSTART").is_some_and(|v| v == "1") {
        return Err(NoLaunch::Disabled);
    }
    let exe = std::env::current_exe().map_err(|_| NoLaunch::OutsideApp)?;
    // macOS: through a symlink such as `/usr/local/bin/serp` to the real
    // file. Not on Windows, where `canonicalize` yields a `\\?\` path that
    // would become the app's directory (and trouble for `cmd.exe` children).
    let exe = if cfg!(windows) {
        exe
    } else {
        exe.canonicalize().map_err(|_| NoLaunch::OutsideApp)?
    };
    launch_target(&exe, cfg!(windows), &|p| p.is_file()).ok_or(NoLaunch::OutsideApp)
}

/// `SERPIFF_START_HIDDEN`: set to `1` by a caller that only needs the server (the Orca plugin, docs/design.md §107
/// 「ウィンドウを出さずに起動する」), so the app it starts shows no window.
pub const START_HIDDEN_ENV: &str = "SERPIFF_START_HIDDEN";

/// The app's variable for a start that shows no window until a reveal: the login item's (docs/design.md §17
/// 「常駐とログイン時の起動」). The app reads it the same way whoever set it.
const APP_HOLD_WINDOWS_ENV: &str = "SERPIFF_LAUNCHED_AT_LOGIN";

fn start_hidden() -> bool {
    std::env::var_os(START_HIDDEN_ENV).is_some_and(|v| v == "1")
}

/// `open`'s arguments for the app at `bundle`. `open` does not pass our environment on to the app, so the variables
/// that matter are carried with `--env`: `SERPIFF_HOME` (absolute), and for a hidden start the login item's hold of the
/// windows, with `-g` so the app is not brought to the front either.
fn mac_open_args(bundle: &Path, home: Option<&Path>, hidden: bool) -> Vec<std::ffi::OsString> {
    let mut args: Vec<std::ffi::OsString> = Vec::new();
    if hidden {
        args.push("-g".into());
    }
    if let Some(home) = home {
        let mut var = std::ffi::OsString::from("SERPIFF_HOME=");
        var.push(home);
        args.push("--env".into());
        args.push(var);
    }
    if hidden {
        args.push("--env".into());
        args.push(format!("{APP_HOLD_WINDOWS_ENV}=1").into());
    }
    args.push(bundle.into());
    args
}

/// Starts the app without waiting for it.
pub fn launch(target: &Launch) -> std::io::Result<()> {
    use std::process::{Command, Stdio};
    match target {
        Launch::MacBundle(bundle) => {
            // `open` returns once LaunchServices has the app; the app's own
            // process is not our child.
            // `open` does not pass our environment on to the app: what it
            // needs is carried by `mac_open_args`.
            let home = std::env::var_os("SERPIFF_HOME").map(|home| {
                // Absolute: the app is started by launchd, whose current
                // directory is `/`.
                std::path::absolute(&home).unwrap_or_else(|_| home.into())
            });
            let status = Command::new("open")
                .args(mac_open_args(bundle, home.as_deref(), start_hidden()))
                .status()?;
            if status.success() {
                Ok(())
            } else {
                Err(std::io::Error::other(crate::lang::t(
                    Message::SerpStartOpenFailed,
                    &[
                        ("path", &bundle.display().to_string()),
                        ("status", &status.to_string()),
                    ],
                )))
            }
        }
        Launch::WindowsExe(exe) => {
            let mut cmd = Command::new(exe);
            // Not the terminal's directory: that would stay held (and keep a
            // worktree from being removed) for as long as the app runs.
            if let Some(dir) = exe.parent() {
                cmd.current_dir(dir);
            }
            cmd.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                const DETACHED_PROCESS: u32 = 0x0000_0008;
                const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
                cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
            }
            cmd.spawn().map(|_| ())
        }
    }
}

/// `<X>.app` when `exe` is `<X>.app/Contents/MacOS/<name>`.
pub fn app_bundle_of(exe: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    let is = |p: &Path, name: &str| p.file_name().is_some_and(|n| n == name);
    (is(macos, "MacOS")
        && is(contents, "Contents")
        && bundle.extension().is_some_and(|e| e == "app"))
    .then(|| bundle.to_path_buf())
}

/// The executable of the process `pid` (for pointing at the `serp` next to the
/// running server, docs/design.md §30 「`serp` とサーバーの版の食い違い」).
/// `None` when it cannot be told.
#[cfg(target_os = "macos")]
pub fn exe_path_of(pid: u32) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let mut buf = vec![0u8; 4096];
    // SAFETY: `buf` is valid for `buf.len()` bytes.
    let n = unsafe { libc::proc_pidpath(pid as i32, buf.as_mut_ptr().cast(), buf.len() as u32) };
    if n <= 0 {
        return None;
    }
    buf.truncate(n as usize);
    Some(PathBuf::from(std::ffi::OsStr::from_bytes(&buf)))
}

#[cfg(target_os = "linux")]
pub fn exe_path_of(pid: u32) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/exe")).ok()
}

#[cfg(windows)]
pub fn exe_path_of(pid: u32) -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    };
    // SAFETY: plain Win32 calls; the handle is closed before returning and
    // `buf` is valid for `len` UTF-16 units.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut buf = vec![0u16; 32768];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len);
        CloseHandle(handle);
        (ok != 0).then(|| PathBuf::from(std::ffi::OsString::from_wide(&buf[..len as usize])))
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
pub fn exe_path_of(_pid: u32) -> Option<PathBuf> {
    None
}

/// macOS: brings the running app to the front. Called AFTER `POST
/// /api/open-requests` / `/api/cli-errors` answered (docs/design.md
/// §30 "前面に出す"); a no-op elsewhere.
///
/// Finds the bundle from the executable path of `server.json`'s pid and runs
/// `open -a <bundle>`. `open -b com.serpiff` is deliberately not used: a
/// bundle id can launch or raise a different copy (e.g.
/// `/Applications/serpiff.app`) than the one that is actually running; the
/// path points at exactly this process's bundle. Outside a `.app` (a dev
/// build's bare executable) nothing is done. A failing `open` only warns.
pub fn bring_app_to_front(server: &ServerFile) {
    #[cfg(target_os = "macos")]
    {
        let Some(bundle) = exe_path_of(server.pid).and_then(|exe| app_bundle_of(&exe)) else {
            return;
        };
        match std::process::Command::new("open")
            .arg("-a")
            .arg(&bundle)
            .status()
        {
            Ok(status) if status.success() => {}
            Ok(status) => eprintln!(
                "{}",
                crate::lang::t(
                    Message::SerpFrontOpenFailed,
                    &[
                        ("path", &bundle.display().to_string()),
                        ("status", &status.to_string()),
                    ],
                )
            ),
            Err(e) => eprintln!(
                "{}",
                crate::lang::t(Message::SerpFrontRunFailed, &[("error", &e.to_string())])
            ),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = server;
    }
}

#[cfg(test)]
mod bundle_tests {
    use super::*;

    #[test]
    fn launch_target_follows_the_shipped_layout() {
        let none = |_: &Path| false;
        assert_eq!(
            launch_target(
                Path::new("/Applications/serpiff.app/Contents/MacOS/serp"),
                false,
                &none
            ),
            Some(Launch::MacBundle(PathBuf::from(
                "/Applications/serpiff.app"
            )))
        );
        assert_eq!(
            launch_target(Path::new("/x/target/debug/serp"), false, &none),
            None
        );
    }

    #[test]
    fn windows_needs_the_installers_uninstaller_next_to_serp() {
        let exe = Path::new("/opt/serpiff/SERP.EXE");
        let all = |_: &Path| true;
        assert_eq!(
            launch_target(exe, true, &all),
            Some(Launch::WindowsExe(PathBuf::from(
                "/opt/serpiff/serpiff.exe"
            )))
        );
        // A build directory: both exes, no uninstaller.
        let build_dir = |p: &Path| !p.ends_with("uninstall.exe");
        assert_eq!(launch_target(exe, true, &build_dir), None);
        // No app exe next to it.
        let no_app = |p: &Path| !p.ends_with("serpiff.exe");
        assert_eq!(launch_target(exe, true, &no_app), None);
        assert_eq!(
            launch_target(Path::new("/opt/serpiff/other.exe"), true, &all),
            None
        );
    }

    #[test]
    fn a_hidden_start_holds_the_windows_and_stays_in_the_background() {
        let bundle = Path::new("/Applications/serpiff.app");
        let plain: Vec<_> = mac_open_args(bundle, None, false);
        assert_eq!(
            plain,
            vec![std::ffi::OsString::from("/Applications/serpiff.app")]
        );
        let hidden = mac_open_args(bundle, Some(Path::new("/h")), true);
        assert_eq!(
            hidden,
            [
                "-g",
                "--env",
                "SERPIFF_HOME=/h",
                "--env",
                "SERPIFF_LAUNCHED_AT_LOGIN=1",
                "/Applications/serpiff.app"
            ]
            .map(std::ffi::OsString::from)
            .to_vec()
        );
    }

    #[test]
    fn extracts_the_app_bundle() {
        assert_eq!(
            app_bundle_of(Path::new(
                "/Applications/serpiff.app/Contents/MacOS/serpiff"
            )),
            Some(PathBuf::from("/Applications/serpiff.app"))
        );
        assert_eq!(app_bundle_of(Path::new("/x/target/debug/serpiff")), None);
        assert_eq!(
            app_bundle_of(Path::new("/x/serpiff.app/Contents/Resources/serpiff")),
            None
        );
        assert_eq!(app_bundle_of(Path::new("/MacOS/serpiff")), None);
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn own_pid_is_alive_and_a_reaped_child_is_not() {
        assert!(pid_alive(std::process::id()));
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert!(!pid_alive(pid));
        assert!(!pid_alive(0));
    }
}
