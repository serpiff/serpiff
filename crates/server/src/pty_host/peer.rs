//! Who is at the other end of a Unix socket (docs/design.md §99 "接続を許す
//! 相手"), checked by both sides: the same user and the same executable path.
//!
//! The process is identified by its audit token (`LOCAL_PEERTOKEN`, which
//! also gives the executable path through `proc_pidpath_audittoken`). What the
//! kernel returns is the process that **wrote last** on the socket, as of the
//! moment it is asked, and not the one that connected: a program that connects,
//! forks, and execs serpiff in the parent while the child keeps writing would
//! look like serpiff until the child writes, and one that execs after connecting
//! looks like what it execs. So the check is made at the one moment that
//! matters: when the frame that carries the host's random nonce arrives (the
//! confirmation of [`wire`](super::wire)). Only a process that read the nonce
//! can write it, and the kernel then names that process.
//!
//! One check at the confirmation is still not enough: the process that writes
//! it could be one that connected as something else and execs serpiff right
//! after writing (while a child that shares the socket goes on to write the
//! requests). So the host also checks when it reads the hello, before it
//! sends the nonce, and requires the process at the confirmation to be that
//! very process in that very state ([`Peer::same_process`]: pid and pidversion,
//! which changes at an exec). To pass the first check the process must already
//! be serpiff, and then it is the one that must write the confirmation; a
//! child that writes instead has another pid.
//!
//! The server's side asks only for the user ([`check_peer_user`]): the host
//! it connects to may have been started by an older app whose executable has
//! been renamed away by an update, so its path no longer matches, and the
//! socket's directory is private to the user anyway.
//!
//! Only macOS.

use std::ffi::OsStr;
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use tokio::net::UnixStream;

/// `audit_token_t`.
#[repr(C)]
#[derive(Clone, Copy)]
struct AuditToken {
    val: [u32; 8],
}

unsafe extern "C" {
    /// libproc, macOS 11 and later.
    fn proc_pidpath_audittoken(
        token: *const AuditToken,
        buffer: *mut libc::c_void,
        size: u32,
    ) -> libc::c_int;
}

/// Who was at the other end of a socket when it was asked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Peer {
    pub uid: u32,
    /// The process and the version of its pid (changes when it execs).
    pub pid: u32,
    pub pidversion: u32,
    pub exe: PathBuf,
}

impl Peer {
    /// Whether `other` is the very same process, in the very same state: no
    /// exec in between, and not another process that has the socket.
    pub fn same_process(&self, other: &Peer) -> bool {
        self.pid == other.pid && self.pidversion == other.pidversion
    }
}

/// The process at the other end of `stream`, as of now. `Err` if it cannot be
/// told.
fn peer_of(stream: &UnixStream) -> io::Result<Peer> {
    let mut token = AuditToken { val: [0; 8] };
    let mut len = std::mem::size_of::<AuditToken>() as libc::socklen_t;
    // SAFETY: `token` is as large as `len` says.
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERTOKEN,
            (&mut token as *mut AuditToken).cast(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    // `audit_token_to_euid`, `_to_pid`, `_to_pidversion`.
    let (uid, pid, pidversion) = (token.val[1], token.val[5], token.val[7]);
    let mut buf = vec![0u8; 4096];
    // SAFETY: the buffer is as long as the size passed.
    let n = unsafe { proc_pidpath_audittoken(&token, buf.as_mut_ptr().cast(), buf.len() as u32) };
    if n <= 0 {
        return Err(io::Error::other(
            "the peer's executable cannot be found (it changed or ended)",
        ));
    }
    Ok(Peer {
        uid,
        pid,
        pidversion,
        exe: PathBuf::from(OsStr::from_bytes(&buf[..n as usize])),
    })
}

/// Whether a connection from a process of user `peer_uid` running `peer_exe`
/// may use the host of `own_uid` running `own_exe`. No known path is a no.
pub fn peer_allowed(peer_uid: u32, own_uid: u32, peer_exe: Option<&Path>, own_exe: &Path) -> bool {
    peer_uid == own_uid && peer_exe == Some(own_exe)
}

/// [`peer_allowed`] for a connected stream, against this process's user and
/// `own_exe`. `Err` has the reason.
pub fn check_peer(stream: &UnixStream, own_exe: &Path) -> Result<Peer, String> {
    // SAFETY: plain syscall.
    let own_uid = unsafe { libc::geteuid() };
    let peer = peer_of(stream).map_err(|e| format!("the peer cannot be identified: {e}"))?;
    if peer_allowed(peer.uid, own_uid, Some(&peer.exe), own_exe) {
        Ok(peer)
    } else {
        Err(format!(
            "uid {} (own {own_uid}), executable {}",
            peer.uid,
            peer.exe.display()
        ))
    }
}

/// Whether the process at the other end of `stream` is of this user (what a
/// server checks of the host it connects to; see the module's text).
pub fn check_peer_user(stream: &UnixStream) -> Result<(), String> {
    // SAFETY: plain syscall.
    let own_uid = unsafe { libc::geteuid() };
    let cred = stream
        .peer_cred()
        .map_err(|e| format!("the peer cannot be identified: {e}"))?;
    if cred.uid() == own_uid {
        Ok(())
    } else {
        Err(format!("uid {} (own {own_uid})", cred.uid()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peer(pid: u32, pidversion: u32) -> Peer {
        Peer {
            uid: 501,
            pid,
            pidversion,
            exe: PathBuf::from("/a/serpiff"),
        }
    }

    #[test]
    fn only_the_same_process_in_the_same_state_is_the_same() {
        assert!(peer(10, 4).same_process(&peer(10, 4)));
        // Another process (a child that shares the socket).
        assert!(!peer(10, 4).same_process(&peer(11, 4)));
        // The same pid after an exec.
        assert!(!peer(10, 4).same_process(&peer(10, 5)));
    }
}
