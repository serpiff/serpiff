//! Consent to the EULA and the privacy policy (docs/design.md §22 「使用許諾契約書と
//! プライバシーポリシーへの同意」): the documents' versions, read from the
//! text itself, and the stored records.
//!
//! The documents are `legal/EULA.md` and `legal/PRIVACY.md`, embedded at
//! build time. The version is the number on the `第N版（…）` line of the text,
//! so there is no separate constant to drift from it.

use std::sync::LazyLock;

use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::store::{SETTING_CONSENT, Store};
use crate::timestamp::format_rfc3339;

/// The EULA text (`legal/EULA.md`).
pub const EULA_TEXT: &str = include_str!("../../../legal/EULA.md");

/// The privacy policy text (`legal/PRIVACY.md`).
pub const PRIVACY_TEXT: &str = include_str!("../../../legal/PRIVACY.md");

/// The version on the first `第N版` line of `text` (`N` is ASCII digits), or
/// `None` when there is no such line or `N` does not fit in `u32` (the first
/// `第<digits>版` line decides; later lines are not tried). Other lines starting with `第` (`第 5 条`,
/// `第x版`) are not version lines and are skipped.
pub fn parse_version(text: &str) -> Option<u32> {
    text.lines().find_map(|line| {
        let rest = line.trim().strip_prefix('第')?;
        let digits_len = rest.chars().take_while(char::is_ascii_digit).count();
        let (digits, after) = rest.split_at(digits_len);
        if digits.is_empty() || !after.starts_with('版') {
            return None;
        }
        Some(digits.parse().ok())
    })?
}

/// The current versions of the two documents.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Versions {
    pub eula: u32,
    pub privacy: u32,
}

/// The versions of the embedded documents, or which document has no readable
/// `第N版` line. `serve_with` calls this first so a broken text is an error it
/// can report, not a panic inside a spawned task.
pub fn try_current_versions() -> std::result::Result<Versions, &'static str> {
    Ok(Versions {
        eula: parse_version(EULA_TEXT).ok_or("legal/EULA.md")?,
        privacy: parse_version(PRIVACY_TEXT).ok_or("legal/PRIVACY.md")?,
    })
}

static CURRENT: LazyLock<Versions> = LazyLock::new(|| {
    try_current_versions().unwrap_or_else(|doc| panic!("{doc} has no readable `第N版` line"))
});

/// The versions of the embedded documents, read once. Panics when a text has
/// no readable version line; `serve_with` checks [`try_current_versions`]
/// first, and the tests below keep it from shipping.
pub fn current_versions() -> Versions {
    *CURRENT
}

/// One agreement: the versions shown and when it was accepted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConsentRecord {
    pub eula_version: u32,
    pub privacy_version: u32,
    /// RFC 3339, UTC.
    pub accepted_at: String,
    /// RFC 3339, UTC: when the user declined after agreeing (docs/design.md §22).
    /// A withdrawn record no longer counts; it stays as history.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub withdrawn_at: Option<String>,
}

/// `GET /api/consent`'s body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConsentStatus {
    /// No agreement to the current versions yet.
    pub required: bool,
    pub eula_version: u32,
    pub privacy_version: u32,
    /// The last record unless it is withdrawn (so the screen can say that a version
    /// went up); `None` on a first run and after a withdrawal.
    pub accepted: Option<ConsentRecord>,
}

/// All records, oldest first; empty when absent or unreadable.
pub fn load_records(store: &Store) -> Result<Vec<ConsentRecord>> {
    Ok(store
        .get_setting(SETTING_CONSENT)?
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default())
}

/// The status against `versions`: only the last record counts.
pub fn status(store: &Store, versions: Versions) -> Result<ConsentStatus> {
    let accepted = load_records(store)?
        .pop()
        .filter(|r| r.withdrawn_at.is_none());
    let required = !accepted
        .as_ref()
        .is_some_and(|r| r.eula_version == versions.eula && r.privacy_version == versions.privacy);
    Ok(ConsentStatus {
        required,
        eula_version: versions.eula,
        privacy_version: versions.privacy,
        accepted,
    })
}

/// Why [`accept`] did not record.
#[derive(Debug, PartialEq, Eq)]
pub enum AcceptError {
    /// The versions shown on the screen are not the current ones.
    StaleVersion,
}

/// Appends a record when `shown` (what the screen displayed) is the current
/// versions; `now` is Unix seconds. Answers like [`status`]. Records nothing when
/// the last record is already for the current versions and not withdrawn (two
/// windows showing the screen at once both press the button; docs/design.md §89).
pub fn accept(
    store: &Store,
    current: Versions,
    shown: Versions,
    now: i64,
) -> Result<std::result::Result<ConsentStatus, AcceptError>> {
    if shown != current {
        return Ok(Err(AcceptError::StaleVersion));
    }
    // Read-then-write without a transaction: the server calls this under its
    // consent lock (`CONSENT_WRITE`), so nothing comes between the read and the
    // write. Called concurrently without that lock, the check for a record of the
    // same versions can miss and two records can be stacked.
    let mut records = load_records(store)?;
    if records.last().is_some_and(|r| {
        r.withdrawn_at.is_none()
            && r.eula_version == current.eula
            && r.privacy_version == current.privacy
    }) {
        return status(store, current).map(Ok);
    }
    records.push(ConsentRecord {
        eula_version: current.eula,
        privacy_version: current.privacy,
        accepted_at: format_rfc3339(now),
        withdrawn_at: None,
    });
    let raw = serde_json::to_string(&records).expect("ConsentRecord serializes");
    store.set_setting(SETTING_CONSENT, &raw)?;
    status(store, current).map(Ok)
}

/// Withdraws the agreement: sets `withdrawn_at` (`now` is Unix seconds) on the last
/// record when there is one and it is not withdrawn already. No record is deleted.
/// Answers like [`status`].
pub fn withdraw(store: &Store, current: Versions, now: i64) -> Result<ConsentStatus> {
    let mut records = load_records(store)?;
    if let Some(last) = records.last_mut()
        && last.withdrawn_at.is_none()
    {
        last.withdrawn_at = Some(format_rfc3339(now));
        let raw = serde_json::to_string(&records).expect("ConsentRecord serializes");
        store.set_setting(SETTING_CONSENT, &raw)?;
    }
    status(store, current)
}

#[cfg(test)]
mod tests {
    use super::*;

    const V1: Versions = Versions {
        eula: 1,
        privacy: 1,
    };

    #[test]
    fn the_embedded_documents_have_readable_versions() {
        assert!(parse_version(EULA_TEXT).is_some());
        assert!(parse_version(PRIVACY_TEXT).is_some());
        assert_eq!(try_current_versions(), Ok(current_versions()));
        let v = current_versions();
        assert!(v.eula >= 1 && v.privacy >= 1);
    }

    #[test]
    fn parse_version_reads_the_first_version_line() {
        assert_eq!(parse_version("# t\n\n第3版（2026-10-07）\n"), Some(3));
        assert_eq!(parse_version("第12版"), Some(12));
        assert_eq!(parse_version("  第4版（制定日）"), Some(4));
        assert_eq!(
            parse_version("第2版（2026年10月10日制定、2026年10月16日改定）"),
            Some(2)
        );
        assert_eq!(parse_version("# t\nno version\n"), None);
        // The old `版: N` form is no longer read.
        assert_eq!(parse_version("版: 1（2026 年 10 月 10 日制定）"), None);
        // Lines that merely start with 第 are not version lines.
        assert_eq!(parse_version("第 5 条 定義\n第x版\n第1章\n第2版"), Some(2));
        assert_eq!(parse_version("第 5 条\n第x版\n第1章"), None);
        // The first `第N版` line decides.
        assert_eq!(parse_version("第1版\n第2版"), Some(1));
        // Too big for u32: None, and the next line is not tried.
        assert_eq!(parse_version("第99999999999版\n第2版"), None);
    }

    #[test]
    fn required_until_the_current_versions_are_accepted() {
        let store = Store::open_in_memory().unwrap();
        let s = status(&store, V1).unwrap();
        assert!(s.required && s.accepted.is_none());

        let s = accept(&store, V1, V1, 1_791_331_200).unwrap().unwrap();
        assert!(!s.required);
        assert_eq!(
            s.accepted,
            Some(ConsentRecord {
                eula_version: 1,
                privacy_version: 1,
                accepted_at: "2026-10-07T00:00:00Z".into(),
                withdrawn_at: None,
            })
        );

        // A version going up asks again, and the old record is still the last.
        let v2 = Versions {
            eula: 2,
            privacy: 1,
        };
        let s = status(&store, v2).unwrap();
        assert!(s.required);
        assert_eq!(s.accepted.unwrap().eula_version, 1);
        accept(&store, v2, v2, 1_791_331_300).unwrap().unwrap();
        assert_eq!(load_records(&store).unwrap().len(), 2);
        assert!(!status(&store, v2).unwrap().required);
    }

    #[test]
    fn accepting_the_same_versions_twice_records_once() {
        let store = Store::open_in_memory().unwrap();
        let first = accept(&store, V1, V1, 1).unwrap().unwrap();
        let second = accept(&store, V1, V1, 2).unwrap().unwrap();
        assert_eq!(first, second);
        let records = load_records(&store).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].accepted_at, "1970-01-01T00:00:01Z");
        // After a withdrawal the same versions are recorded again.
        withdraw(&store, V1, 3).unwrap();
        let s = accept(&store, V1, V1, 4).unwrap().unwrap();
        assert!(!s.required);
        let records = load_records(&store).unwrap();
        assert_eq!(records.len(), 2);
        assert!(records[0].withdrawn_at.is_some() && records[1].withdrawn_at.is_none());
        // A stale post is still refused before anything is looked at.
        let v2 = Versions {
            eula: 2,
            privacy: 1,
        };
        assert_eq!(
            accept(&store, V1, v2, 5).unwrap(),
            Err(AcceptError::StaleVersion)
        );
        assert_eq!(load_records(&store).unwrap().len(), 2);
    }

    #[test]
    fn only_the_last_record_counts() {
        let store = Store::open_in_memory().unwrap();
        let v2 = Versions {
            eula: 2,
            privacy: 1,
        };
        accept(&store, V1, V1, 1).unwrap().unwrap();
        accept(&store, v2, v2, 2).unwrap().unwrap();
        assert!(!status(&store, v2).unwrap().required);
        // Records are [v1, v2]; a later v1 record makes the current v2 required again.
        accept(&store, V1, V1, 3).unwrap().unwrap();
        assert!(status(&store, v2).unwrap().required);
        assert!(!status(&store, V1).unwrap().required);
    }

    #[test]
    fn a_stale_version_is_refused_and_nothing_is_recorded() {
        let store = Store::open_in_memory().unwrap();
        let v2 = Versions {
            eula: 2,
            privacy: 1,
        };
        assert_eq!(
            accept(&store, v2, V1, 0).unwrap().unwrap_err(),
            AcceptError::StaleVersion
        );
        assert!(load_records(&store).unwrap().is_empty());
    }

    #[test]
    fn garbage_is_no_record() {
        let store = Store::open_in_memory().unwrap();
        store.set_setting(SETTING_CONSENT, "{").unwrap();
        assert!(status(&store, V1).unwrap().required);
        accept(&store, V1, V1, 0).unwrap().unwrap();
        assert!(!status(&store, V1).unwrap().required);
    }

    #[test]
    fn withdrawing_requires_consent_again_and_keeps_the_history() {
        let store = Store::open_in_memory().unwrap();
        accept(&store, V1, V1, 1_791_331_200).unwrap().unwrap();
        let s = withdraw(&store, V1, 1_791_331_300).unwrap();
        assert!(s.required);
        assert_eq!(s.accepted, None);
        let records = load_records(&store).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(
            records[0].withdrawn_at.as_deref(),
            Some("2026-10-07T00:01:40Z")
        );
        // Withdrawing again keeps the first time.
        withdraw(&store, V1, 1_791_339_999).unwrap();
        assert_eq!(
            load_records(&store).unwrap()[0].withdrawn_at.as_deref(),
            Some("2026-10-07T00:01:40Z")
        );
    }

    #[test]
    fn withdrawing_without_a_record_is_a_no_op() {
        let store = Store::open_in_memory().unwrap();
        let s = withdraw(&store, V1, 5).unwrap();
        assert!(s.required && s.accepted.is_none());
        assert!(load_records(&store).unwrap().is_empty());
        assert_eq!(store.get_setting(SETTING_CONSENT).unwrap(), None);
    }

    #[test]
    fn agreeing_again_after_a_withdrawal_works() {
        let store = Store::open_in_memory().unwrap();
        accept(&store, V1, V1, 1).unwrap().unwrap();
        withdraw(&store, V1, 2).unwrap();
        let s = accept(&store, V1, V1, 3).unwrap().unwrap();
        assert!(!s.required);
        assert_eq!(s.accepted.unwrap().withdrawn_at, None);
        let records = load_records(&store).unwrap();
        assert_eq!(records.len(), 2);
        assert!(records[0].withdrawn_at.is_some());
        // Only the last record is withdrawn by a second withdrawal.
        withdraw(&store, V1, 4).unwrap();
        let records = load_records(&store).unwrap();
        assert!(records[1].withdrawn_at.is_some());
        assert!(status(&store, V1).unwrap().required);
    }

    #[test]
    fn records_without_withdrawn_at_still_parse() {
        let store = Store::open_in_memory().unwrap();
        store
            .set_setting(
                SETTING_CONSENT,
                r#"[{"eula_version":1,"privacy_version":1,"accepted_at":"2026-10-07T00:00:00Z"}]"#,
            )
            .unwrap();
        let s = status(&store, V1).unwrap();
        assert!(!s.required);
        assert_eq!(s.accepted.unwrap().withdrawn_at, None);
        // A live record serializes without the field.
        accept(&store, V1, V1, 0).unwrap().unwrap();
        let raw = store.get_setting(SETTING_CONSENT).unwrap().unwrap();
        assert!(!raw.contains("withdrawn_at"));
    }
}
