//! `GET /api/features`: what this server's machine can do, for the web to leave out what it cannot
//! (docs/design.md §109). Read once per page (the values do not change during a run). Not the
//! app's own features (a second window, residency): the app tells the page those itself
//! (`window_role`'s `can_open_new_window`), since the page may be in a browser on another machine.
//!
//! Only what the page cannot find out from the answer of the feature itself belongs here: today
//! the Mac-awake button (§86), which does not exist on Windows. Unity / Xcode detection and the
//! Orca plugin are decided by `cfg` where they are produced, so nothing of them reaches the page.

use axum::Json;
use serde::Serialize;

#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Features {
    /// Whether `/api/keep-awake` can keep the machine awake (§86).
    keep_awake: bool,
}

fn features() -> Features {
    Features {
        keep_awake: crate::keep_awake::SUPPORTED,
    }
}

pub(super) async fn get() -> Json<Features> {
    Json(features())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keep_awake_follows_the_platform() {
        assert_eq!(features().keep_awake, !cfg!(windows));
    }

    #[test]
    fn the_answer_is_one_flat_object() {
        let json = serde_json::to_value(Features { keep_awake: false }).unwrap();
        assert_eq!(json, serde_json::json!({ "keep_awake": false }));
    }
}
