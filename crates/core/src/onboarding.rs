//! The first-run onboarding's record (docs/design.md §22 「初回起動の案内」).
//!
//! `settings.onboarding` holds `{ started_at, completed_at }`. `started_at` is
//! written when the very first consent is recorded, which tells someone who is
//! new from someone who used a version before the onboarding (they have consent
//! records, or registered repositories before any consent was asked for, but no
//! `started_at`, so the onboarding is never shown to them).

use serde::{Deserialize, Serialize};

use crate::consent;
use crate::error::Result;
use crate::store::{SETTING_ONBOARDING, Store};
use crate::timestamp::format_rfc3339;

/// The stored value. Both are RFC 3339, UTC.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OnboardingRecord {
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
}

/// The screen to resume from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Step {
    /// ① (nothing agreed yet).
    Welcome,
    /// ③ onwards: some consent record exists. This does not check that the record is
    /// for the current versions (the web reads `/api/consent` first and shows ②
    /// when it is required); the web skips ③ when `GET /api/setup` is ready.
    Setup,
}

/// `GET` / `POST /api/onboarding`'s body.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct OnboardingStatus {
    pub required: bool,
    pub step: Step,
}

/// The stored record; empty when absent or unreadable.
pub fn load(store: &Store) -> Result<OnboardingRecord> {
    Ok(store
        .get_setting(SETTING_ONBOARDING)?
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default())
}

fn save(store: &Store, record: &OnboardingRecord) -> Result<()> {
    let raw = serde_json::to_string(record).expect("OnboardingRecord serializes");
    store.set_setting(SETTING_ONBOARDING, &raw)
}

/// `step` follows only whether any consent record exists, not whether it is for
/// the current versions. The onboarding is required when it has not been completed and either it was
/// started (resuming) or the person is new: nothing was ever agreed to and no repository is registered
/// (v0.1.0, before the release, asked for no agreement, so its users are told apart by their repositories).
pub fn status(store: &Store) -> Result<OnboardingStatus> {
    let record = load(store)?;
    let has_consent = !consent::load_records(store)?.is_empty();
    let is_new = !has_consent && !store.has_repos()?;
    let required = record.completed_at.is_none() && (record.started_at.is_some() || is_new);
    let step = if required && has_consent {
        Step::Setup
    } else {
        Step::Welcome
    };
    Ok(OnboardingStatus { required, step })
}

/// Marks the onboarding as started at `now` (Unix seconds), unless there is a
/// record already. Called when the first consent record is written.
pub fn begin_if_absent(store: &Store, now: i64) -> Result<()> {
    if load(store)? != OnboardingRecord::default() {
        return Ok(());
    }
    save(
        store,
        &OnboardingRecord {
            started_at: Some(format_rfc3339(now)),
            completed_at: None,
        },
    )
}

/// Records the completion at `now`, keeping `started_at`; answers like [`status`].
pub fn complete(store: &Store, now: i64) -> Result<OnboardingStatus> {
    let mut record = load(store)?;
    record.completed_at = Some(format_rfc3339(now));
    save(store, &record)?;
    status(store)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::consent::{Versions, accept};

    const V1: Versions = Versions {
        eula: 1,
        privacy: 1,
    };

    #[test]
    fn a_new_store_needs_the_welcome() {
        let store = Store::open_in_memory().unwrap();
        let s = status(&store).unwrap();
        assert_eq!((s.required, s.step), (true, Step::Welcome));
    }

    #[test]
    fn someone_with_consent_but_no_onboarding_record_is_not_asked() {
        let store = Store::open_in_memory().unwrap();
        accept(&store, V1, V1, 1).unwrap().unwrap();
        let s = status(&store).unwrap();
        assert!(!s.required);
    }

    #[test]
    fn someone_with_repositories_but_no_consent_is_not_asked() {
        let store = Store::open_in_memory().unwrap();
        store
            .insert_repo(&crate::store::NewRepo {
                path: "/repo".into(),
                owner: "o".into(),
                name: "r".into(),
                worktree_root: None,
            })
            .unwrap();
        assert!(!status(&store).unwrap().required);
    }

    #[test]
    fn started_then_a_repository_is_added_keeps_the_onboarding() {
        let store = Store::open_in_memory().unwrap();
        begin_if_absent(&store, 1).unwrap();
        store
            .insert_repo(&crate::store::NewRepo {
                path: "/repo".into(),
                owner: "o".into(),
                name: "r".into(),
                worktree_root: None,
            })
            .unwrap();
        assert!(status(&store).unwrap().required);
    }

    #[test]
    fn started_then_completed() {
        let store = Store::open_in_memory().unwrap();
        accept(&store, V1, V1, 1).unwrap().unwrap();
        begin_if_absent(&store, 1_791_331_200).unwrap();
        let s = status(&store).unwrap();
        assert_eq!((s.required, s.step), (true, Step::Setup));

        // A second begin keeps the first time.
        begin_if_absent(&store, 1_791_331_300).unwrap();
        let s = complete(&store, 1_791_331_400).unwrap();
        assert!(!s.required);
        assert_eq!(
            load(&store).unwrap(),
            OnboardingRecord {
                started_at: Some("2026-10-07T00:00:00Z".into()),
                completed_at: Some("2026-10-07T00:03:20Z".into()),
            }
        );
    }

    #[test]
    fn completing_without_a_start_keeps_started_at_null() {
        let store = Store::open_in_memory().unwrap();
        complete(&store, 0).unwrap();
        let record = load(&store).unwrap();
        assert_eq!(record.started_at, None);
        assert!(record.completed_at.is_some());
        assert!(!status(&store).unwrap().required);
    }

    #[test]
    fn garbage_is_no_record() {
        let store = Store::open_in_memory().unwrap();
        store.set_setting(SETTING_ONBOARDING, "[").unwrap();
        assert!(status(&store).unwrap().required);
    }
}
