//! The channel between a [`HostClient`](super::HostClient) and a
//! [`PtyHost`](super::PtyHost). In memory inside one process, or (a pair made
//! by [`wire`](super::wire)) on a Unix domain socket (docs/design.md §99).
//!
//! Both directions are unbounded queues, so a send is synchronous and keeps
//! the order of the calls. Flow is limited by the credit of
//! [`protocol`](super::protocol), not by the queues.

use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio_util::sync::CancellationToken;

use super::protocol::{HostMessage, Request};

/// The server's end.
pub struct ClientEnd {
    pub tx: UnboundedSender<Request>,
    pub rx: UnboundedReceiver<HostMessage>,
    /// Cancelled by the client when it gives up on the host, so a transport
    /// that holds something open (a socket) lets go of it.
    pub close: CancellationToken,
}

/// The host's end.
pub struct HostEnd {
    pub rx: UnboundedReceiver<Request>,
    pub tx: UnboundedSender<HostMessage>,
}

/// A connected pair inside one process.
pub fn in_memory() -> (ClientEnd, HostEnd) {
    let (request_tx, request_rx) = unbounded_channel();
    let (message_tx, message_rx) = unbounded_channel();
    (
        ClientEnd {
            tx: request_tx,
            rx: message_rx,
            close: CancellationToken::new(),
        },
        HostEnd {
            rx: request_rx,
            tx: message_tx,
        },
    )
}
