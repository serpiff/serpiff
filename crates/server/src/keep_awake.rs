//! Keeping the Mac awake (docs/design.md §86): one `caffeinate -i -w <our pid>` child process for
//! the whole serpiff, held in memory only. The state is "a child is running"; a child that ended
//! by itself (killed from outside) reads as off.

use std::ffi::OsString;
use std::io;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

/// Whether this OS can keep the machine awake the way serpiff does (`caffeinate`). Windows
/// cannot (docs/design.md §109 「Windows では出さないもの」): the API says so and the web hides
/// the button.
pub const SUPPORTED: bool = !cfg!(windows);

/// What is started to keep the Mac awake: a program and its arguments. Tests give it a stand-in
/// such as `/bin/sleep 1000`.
#[derive(Debug, Clone)]
pub struct KeepAwakeCommand {
    pub program: PathBuf,
    pub args: Vec<OsString>,
}

impl KeepAwakeCommand {
    /// `/usr/bin/caffeinate -i -w <this process's pid>` (§86 「server」): `-i` stops only the
    /// idle sleep, and `-w` makes it end by itself within a second when serpiff is gone.
    pub fn caffeinate() -> Self {
        Self {
            program: PathBuf::from("/usr/bin/caffeinate"),
            args: vec![
                "-i".into(),
                "-w".into(),
                std::process::id().to_string().into(),
            ],
        }
    }
}

/// The one keep-awake state of the process. Dropping it ends the child.
pub struct KeepAwake {
    command: KeepAwakeCommand,
    child: Mutex<Option<Child>>,
}

impl Default for KeepAwake {
    fn default() -> Self {
        Self::new(KeepAwakeCommand::caffeinate())
    }
}

impl KeepAwake {
    pub fn new(command: KeepAwakeCommand) -> Self {
        Self {
            command,
            child: Mutex::new(None),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Child>> {
        self.child.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Whether the child is running. One that has ended by itself is reaped and counts as off.
    pub fn is_on(&self) -> bool {
        Self::refresh(&mut self.lock())
    }

    fn refresh(slot: &mut Option<Child>) -> bool {
        let ended = match slot {
            None => return false,
            // An error from `try_wait` leaves us unable to tell; treat the child as gone.
            Some(child) => !matches!(child.try_wait(), Ok(None)),
        };
        if ended {
            *slot = None;
        }
        !ended
    }

    /// Turns it on or off and returns the state after. The same value as now does nothing. When
    /// the child cannot be started the state stays off and the error is returned.
    pub fn set(&self, on: bool) -> io::Result<bool> {
        let mut slot = self.lock();
        let now = Self::refresh(&mut slot);
        if on == now {
            return Ok(now);
        }
        if on {
            let child = Command::new(&self.command.program)
                .args(&self.command.args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?;
            *slot = Some(child);
        } else {
            Self::kill(&mut slot);
        }
        Ok(on)
    }

    /// Ends the child if there is one (the server's shutdown).
    pub fn stop(&self) {
        Self::kill(&mut self.lock());
    }

    fn kill(slot: &mut Option<Child>) {
        if let Some(mut child) = slot.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    /// The child's pid, for tests.
    #[doc(hidden)]
    pub fn child_id(&self) -> Option<u32> {
        self.lock().as_ref().map(Child::id)
    }
}

impl Drop for KeepAwake {
    fn drop(&mut self) {
        self.stop();
    }
}
