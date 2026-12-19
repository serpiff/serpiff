//! Reviews sent from serpiff, remembered briefly so the review-request list
//! and the PR picker can drop them at once (docs/design.md §34 「対象」,
//! Issue #797). GitHub's search lags behind a submitted review (docs/github-api.md
//! §5), so a refetch right after sending would still list the PR.
//!
//! Memory only (a restart forgets it; at worst a row stays until the search
//! catches up). Times are passed in (`now`) so expiry is testable.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long a sent review is remembered.
pub const REMEMBER_FOR: Duration = Duration::from_secs(10 * 60);

/// `(owner, name, number)`, with owner/name lowercased (GitHub names are case
/// insensitive, and the stored repo's spelling may differ from GitHub's).
type Key = (String, String, u64);

fn key(owner: &str, name: &str, number: u64) -> Key {
    (
        owner.to_ascii_lowercase(),
        name.to_ascii_lowercase(),
        number,
    )
}

#[derive(Debug, Default)]
pub struct RecentReviews {
    /// `(submittedAt as GitHub wrote it, when it was remembered)`.
    entries: Mutex<HashMap<Key, (String, Instant)>>,
}

impl RecentReviews {
    /// Remembers a review submitted at `submitted_at` (replacing an earlier
    /// one for the same PR) and drops expired entries.
    pub fn record(&self, owner: &str, name: &str, number: u64, submitted_at: &str, now: Instant) {
        let mut entries = self.entries.lock().unwrap();
        entries.retain(|_, (_, at)| now.saturating_duration_since(*at) < REMEMBER_FOR);
        entries.insert(key(owner, name, number), (submitted_at.to_string(), now));
    }

    /// The remembered `submittedAt` of the PR, unless expired.
    pub fn submitted_at(
        &self,
        owner: &str,
        name: &str,
        number: u64,
        now: Instant,
    ) -> Option<String> {
        let mut entries = self.entries.lock().unwrap();
        entries.retain(|_, (_, at)| now.saturating_duration_since(*at) < REMEMBER_FOR);
        entries
            .get(&key(owner, name, number))
            .map(|(submitted_at, _)| submitted_at.clone())
    }

    /// Whether a review request of the PR made at `requested_at` is answered
    /// by a remembered review: it was requested at or before the review was
    /// submitted (a request made after it is shown again). An unreadable
    /// timestamp counts as "not answered", like the marks do.
    pub fn answers_request(
        &self,
        owner: &str,
        name: &str,
        number: u64,
        requested_at: &str,
        now: Instant,
    ) -> bool {
        self.submitted_at(owner, name, number, now)
            .is_some_and(|submitted| {
                serpiff_core::timestamp::is_at_or_after(&submitted, requested_at)
            })
    }

    /// Whether the PR was reviewed from serpiff within the window — for the
    /// picker, which has no `requested_at`.
    pub fn is_remembered(&self, owner: &str, name: &str, number: u64, now: Instant) -> bool {
        self.submitted_at(owner, name, number, now).is_some()
    }
}

/// Drops from `rows` those a remembered review answers; returns `total`
/// reduced (saturating) by the number dropped. `fields` reads `(owner, name, number, requested_at)` of one row.
pub fn retain_unanswered<T>(
    reviews: &RecentReviews,
    rows: &mut Vec<T>,
    total: u32,
    now: Instant,
    fields: impl Fn(&T) -> (String, String, u64, String),
) -> u32 {
    let before = rows.len();
    rows.retain(|row| {
        let (owner, name, number, requested_at) = fields(row);
        !reviews.answers_request(&owner, &name, number, &requested_at, now)
    });
    total.saturating_sub(u32::try_from(before - rows.len()).unwrap_or(u32::MAX))
}

/// The picker's review-requested list without the PRs reviewed from serpiff
/// (no `requested_at` there, so any remembered review hides the PR), and its
/// total reduced by the number dropped.
pub fn hide_from_picker<T>(
    reviews: &RecentReviews,
    (owner, name): (&str, &str),
    mut rows: Vec<T>,
    total: u32,
    now: Instant,
    number: impl Fn(&T) -> u64,
) -> (Vec<T>, u32) {
    let before = rows.len();
    rows.retain(|row| !reviews.is_remembered(owner, name, number(row), now));
    let dropped = u32::try_from(before - rows.len()).unwrap_or(u32::MAX);
    (rows, total.saturating_sub(dropped))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SUBMITTED: &str = "2026-10-15T10:00:00Z";

    fn reviews(at: Instant) -> RecentReviews {
        let r = RecentReviews::default();
        r.record("Octo", "Repo", 7, SUBMITTED, at);
        r
    }

    #[test]
    fn answers_a_request_made_at_or_before_the_review() {
        let t0 = Instant::now();
        let r = reviews(t0);
        assert!(r.answers_request("octo", "repo", 7, "2026-10-15T09:00:00Z", t0));
        assert!(r.answers_request("octo", "repo", 7, SUBMITTED, t0));
        // Same instant, written with a fraction and an offset.
        assert!(r.answers_request("octo", "repo", 7, "2026-10-15T19:00:00.000+09:00", t0));
    }

    #[test]
    fn a_later_request_is_shown_again() {
        let t0 = Instant::now();
        let r = reviews(t0);
        assert!(!r.answers_request("octo", "repo", 7, "2026-10-15T10:00:01Z", t0));
    }

    #[test]
    fn other_prs_and_unreadable_times_are_not_answered() {
        let t0 = Instant::now();
        let r = reviews(t0);
        assert!(!r.answers_request("octo", "repo", 8, "2026-10-15T09:00:00Z", t0));
        assert!(!r.answers_request("octo", "other", 7, "2026-10-15T09:00:00Z", t0));
        assert!(!r.answers_request("octo", "repo", 7, "garbage", t0));
    }

    #[test]
    fn owner_and_name_ignore_case() {
        let t0 = Instant::now();
        let r = reviews(t0);
        assert!(r.is_remembered("OCTO", "rEPO", 7, t0));
    }

    #[test]
    fn expires_after_ten_minutes() {
        let t0 = Instant::now();
        let r = reviews(t0);
        let almost = t0 + REMEMBER_FOR - Duration::from_secs(1);
        assert!(r.is_remembered("octo", "repo", 7, almost));
        let after = t0 + REMEMBER_FOR;
        assert!(!r.is_remembered("octo", "repo", 7, after));
        assert!(!r.answers_request("octo", "repo", 7, "2026-10-15T09:00:00Z", after));
    }

    #[test]
    fn picker_drops_remembered_prs_and_reduces_the_total() {
        let t0 = Instant::now();
        let r = reviews(t0);
        let (rows, total) = hide_from_picker(&r, ("octo", "repo"), vec![7u64, 8], 30, t0, |n| *n);
        assert_eq!((rows, total), (vec![8], 29));
        // Expired: nothing dropped.
        let later = t0 + REMEMBER_FOR;
        let (rows, total) =
            hide_from_picker(&r, ("octo", "repo"), vec![7u64, 8], 30, later, |n| *n);
        assert_eq!((rows, total), (vec![7, 8], 30));
        // Never below zero.
        let (_, total) = hide_from_picker(&r, ("octo", "repo"), vec![7u64], 0, t0, |n| *n);
        assert_eq!(total, 0);
    }

    #[test]
    fn a_second_review_replaces_the_first_and_hides_requests_in_between() {
        let t0 = Instant::now();
        let r = reviews(t0);
        // Re-requested at 10:30, shown after the first review...
        assert!(!r.answers_request("octo", "repo", 7, "2026-10-15T10:30:00Z", t0));
        // ...but a second review at 11:00 replaces the first and answers it.
        r.record("octo", "repo", 7, "2026-10-15T11:00:00Z", t0);
        assert!(r.answers_request("octo", "repo", 7, "2026-10-15T10:30:00Z", t0));
    }

    #[test]
    fn retain_unanswered_counts_the_dropped_rows() {
        let t0 = Instant::now();
        let r = reviews(t0);
        // (number, requested_at)
        let mut rows = vec![
            (7, "2026-10-15T09:00:00Z"),
            (7, "2026-10-15T11:00:00Z"),
            (8, "2026-10-15T09:00:00Z"),
        ];
        let total = retain_unanswered(&r, &mut rows, 5, t0, |(n, at)| {
            ("OCTO".into(), "REPO".into(), *n, (*at).into())
        });
        assert_eq!(total, 4);
        assert_eq!(
            rows,
            vec![(7, "2026-10-15T11:00:00Z"), (8, "2026-10-15T09:00:00Z")]
        );
    }
}
