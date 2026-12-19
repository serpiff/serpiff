//! The pty host (docs/design.md §99, layer 1): what owns the terminal's
//! shells, apart from the server side ([`crate::terminal::TerminalHub`]) that
//! asks it to start, feed and stop them.
//!
//! The two talk by the messages of [`protocol`] over a [`transport`]: an
//! in-memory pair of channels inside one process, or, for the app (macOS),
//! a Unix domain socket to a host process of its own ([`wire`], [`daemon`],
//! [`external`], layer 2).

pub mod client;
#[cfg(target_os = "macos")]
pub mod daemon;
#[cfg(target_os = "macos")]
pub mod external;
pub mod host;
#[cfg(target_os = "macos")]
pub mod peer;
pub mod pipe;
pub mod protocol;
pub mod transport;
pub mod wire;

pub use client::{
    Connection, HostClient, HostGone, Out, PipeAttachError, PipeAttached, PipeConn, PipeOut,
    PipeSpawnError, PipeStarted,
};
pub use host::{PtyHost, ShellSpec};
pub use pipe::{LogEntry, LogSource, PipeExit, PipeSnapshot};
pub use protocol::PROTOCOL_VERSION;
pub use transport::{ClientEnd, HostEnd, in_memory};
