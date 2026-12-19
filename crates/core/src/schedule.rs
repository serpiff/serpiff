//! When a bot is woken on a schedule (docs/design.md §77): the kinds of schedule and the pure
//! arithmetic of its occurrences in local time. Everything here takes the time zone and the
//! instant as arguments (the server passes the system zone and the clock; tests pass a fixed
//! zone), so the daylight-saving rules can be tested.
//!
//! An *occurrence* is an instant a schedule is due. A wall time that does not exist (spring
//! forward) is due at the first instant after the gap; an ambiguous one (fall back) is due once,
//! at the earlier instant. Hourly occurrences are the instants whose local minute is the
//! schedule's, so a repeated hour has two of them.

use std::time::Duration;

use jiff::civil::{Date, DateTime, Time, Weekday};
use jiff::tz::{AmbiguousOffset, TimeZone};
use jiff::{SignedDuration, Timestamp};

use crate::bot::validate_schedule_prompt;
use crate::error::{Error, Result};

/// The most schedules one bot has.
pub const MAX_SCHEDULES_PER_BOT: usize = 10;

/// How far ahead of now a `once` schedule may be set (docs/design.md §77: within a year).
const ONCE_HORIZON_DAYS: i64 = 366;

/// How late an occurrence may still run (docs/design.md §77): the schedule's interval or 12
/// hours, whichever is shorter. An hourly one is an hour; every other kind is 12 hours.
const GRACE_HOURLY: Duration = Duration::from_secs(60 * 60);
const GRACE_OTHER: Duration = Duration::from_secs(12 * 60 * 60);

/// The shape of a schedule.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScheduleKind {
    /// Every hour, at minute `minute`.
    Hourly,
    /// Every day at `hour:minute`.
    Daily,
    /// Monday to Friday at `hour:minute`.
    Weekdays,
    /// Every week on `weekday` (0 is Sunday) at `hour:minute`.
    Weekly,
    /// Once, at `once_at` (local, `YYYY-MM-DDTHH:MM`); the schedule goes after its run.
    Once,
}

impl ScheduleKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ScheduleKind::Hourly => "hourly",
            ScheduleKind::Daily => "daily",
            ScheduleKind::Weekdays => "weekdays",
            ScheduleKind::Weekly => "weekly",
            ScheduleKind::Once => "once",
        }
    }

    pub fn parse(s: &str) -> Option<ScheduleKind> {
        Some(match s {
            "hourly" => ScheduleKind::Hourly,
            "daily" => ScheduleKind::Daily,
            "weekdays" => ScheduleKind::Weekdays,
            "weekly" => ScheduleKind::Weekly,
            "once" => ScheduleKind::Once,
            _ => return None,
        })
    }
}

/// When a schedule is due, as the table `bot_schedules` has it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Timing {
    pub kind: ScheduleKind,
    /// 0 to 59. For a `once` schedule, the minute of `once_at`.
    pub minute: u8,
    /// 0 to 23 for daily, weekdays and weekly; `None` otherwise.
    pub hour: Option<u8>,
    /// 0 (Sunday) to 6, for weekly only.
    pub weekday: Option<u8>,
    /// `YYYY-MM-DDTHH:MM` in local time, for once only.
    pub once_at: Option<String>,
}

fn invalid(message: impl Into<String>) -> Error {
    Error::InvalidSchedule(message.into())
}

/// Parses `once_at` (`YYYY-MM-DDTHH:MM`, local wall time).
fn parse_once_at(once_at: &str) -> Result<DateTime> {
    // Exactly the minute form: no seconds, no zone.
    let ok_shape = once_at.len() == 16 && once_at.as_bytes().get(10) == Some(&b'T');
    if !ok_shape {
        return Err(invalid("once_at must be YYYY-MM-DDTHH:MM"));
    }
    once_at
        .parse::<DateTime>()
        .map_err(|_| invalid("once_at must be YYYY-MM-DDTHH:MM"))
}

impl Timing {
    /// A timing built from the fields of a request, checked for its shape: each kind has the
    /// fields it needs and none of the others. For `once`, `minute` is taken from `once_at`
    /// (whatever `minute` was given is ignored).
    pub fn new(
        kind: ScheduleKind,
        minute: Option<i64>,
        hour: Option<i64>,
        weekday: Option<i64>,
        once_at: Option<&str>,
    ) -> Result<Timing> {
        let in_range = |name: &str, v: i64, max: i64| -> Result<u8> {
            if (0..=max).contains(&v) {
                Ok(v as u8)
            } else {
                Err(invalid(format!("{name} must be 0 to {max}")))
            }
        };
        let none = |name: &str, v: Option<i64>| -> Result<()> {
            if v.is_some() {
                Err(invalid(format!("{name} does not apply to this kind")))
            } else {
                Ok(())
            }
        };
        match kind {
            ScheduleKind::Once => {
                none("hour", hour)?;
                none("weekday", weekday)?;
                let once_at = once_at.ok_or_else(|| invalid("once_at is required"))?;
                let at = parse_once_at(once_at)?;
                Ok(Timing {
                    kind,
                    minute: at.minute() as u8,
                    hour: None,
                    weekday: None,
                    once_at: Some(once_at.to_string()),
                })
            }
            _ => {
                if once_at.is_some() {
                    return Err(invalid("once_at applies to a once schedule only"));
                }
                let minute = in_range(
                    "minute",
                    minute.ok_or_else(|| invalid("minute is required"))?,
                    59,
                )?;
                let hour = match kind {
                    ScheduleKind::Hourly => {
                        none("hour", hour)?;
                        None
                    }
                    _ => Some(in_range(
                        "hour",
                        hour.ok_or_else(|| invalid("hour is required"))?,
                        23,
                    )?),
                };
                let weekday = match kind {
                    ScheduleKind::Weekly => Some(in_range(
                        "weekday",
                        weekday.ok_or_else(|| invalid("weekday is required"))?,
                        6,
                    )?),
                    _ => {
                        none("weekday", weekday)?;
                        None
                    }
                };
                Ok(Timing {
                    kind,
                    minute,
                    hour,
                    weekday,
                    once_at: None,
                })
            }
        }
    }

    /// A `once` timing must be in the future and within a year ([`Timing::new`] checks the
    /// shape). Other kinds always pass.
    pub fn check_once_window(&self, zone: &TimeZone, now: Timestamp) -> Result<()> {
        let Some(at) = self.once_instant(zone)? else {
            return Ok(());
        };
        if at <= now {
            return Err(invalid("once_at must be in the future"));
        }
        let horizon = now
            .checked_add(SignedDuration::from_hours(ONCE_HORIZON_DAYS * 24))
            .unwrap_or(now);
        if at > horizon {
            return Err(invalid("once_at must be within a year"));
        }
        Ok(())
    }

    /// The instant of a `once` timing; `None` for the other kinds.
    fn once_instant(&self, zone: &TimeZone) -> Result<Option<Timestamp>> {
        match (&self.kind, &self.once_at) {
            (ScheduleKind::Once, Some(at)) => Ok(Some(instant_of(zone, parse_once_at(at)?))),
            _ => Ok(None),
        }
    }

    /// How late an occurrence may still run.
    pub fn grace(&self) -> Duration {
        match self.kind {
            ScheduleKind::Hourly => GRACE_HOURLY,
            _ => GRACE_OTHER,
        }
    }

    /// The latest occurrence at or before `now`; `None` when there is none (a `once` that is
    /// still to come, or one that is unreadable).
    pub fn latest_due(&self, zone: &TimeZone, now: Timestamp) -> Option<Timestamp> {
        match self.kind {
            ScheduleKind::Once => self
                .once_instant(zone)
                .ok()
                .flatten()
                .filter(|at| *at <= now),
            ScheduleKind::Hourly => latest_hourly(zone, now, self.minute),
            _ => self
                .day_occurrences(zone, now)
                .into_iter()
                .filter(|at| *at <= now)
                .max(),
        }
    }

    /// The first occurrence after `after`.
    pub fn next_due(&self, zone: &TimeZone, after: Timestamp) -> Option<Timestamp> {
        match self.kind {
            ScheduleKind::Once => self
                .once_instant(zone)
                .ok()
                .flatten()
                .filter(|at| *at > after),
            ScheduleKind::Hourly => next_hourly(zone, after, self.minute),
            _ => self
                .day_occurrences(zone, after)
                .into_iter()
                .filter(|at| *at > after)
                .min(),
        }
    }

    /// The occurrences of a daily / weekdays / weekly schedule on the days around `around`
    /// (nine days each way: more than a week, so each side has one of a weekly schedule).
    fn day_occurrences(&self, zone: &TimeZone, around: Timestamp) -> Vec<Timestamp> {
        let (Some(hour), minute) = (self.hour, self.minute) else {
            return Vec::new();
        };
        let Ok(time) = Time::new(hour as i8, minute as i8, 0, 0) else {
            return Vec::new();
        };
        let today = around.to_zoned(zone.clone()).date();
        let mut found = Vec::new();
        for offset in -9i64..=9 {
            let Ok(day) = today.checked_add(SignedDuration::from_hours(offset * 24)) else {
                continue;
            };
            if !self.on_day(day) {
                continue;
            }
            found.push(instant_of(zone, day.to_datetime(time)));
        }
        found
    }

    /// Whether the schedule is due on `day` (its weekday rule).
    fn on_day(&self, day: Date) -> bool {
        match self.kind {
            ScheduleKind::Daily => true,
            ScheduleKind::Weekdays => !matches!(day.weekday(), Weekday::Saturday | Weekday::Sunday),
            ScheduleKind::Weekly => self
                .weekday
                .is_some_and(|w| day.weekday().to_sunday_zero_offset() as u8 == w),
            _ => false,
        }
    }
}

/// The instant a local wall time stands for: a time in a gap is the first instant after the
/// gap, an ambiguous one the earlier instant.
pub fn instant_of(zone: &TimeZone, civil: DateTime) -> Timestamp {
    let ambiguous = zone.to_ambiguous_timestamp(civil);
    if let AmbiguousOffset::Gap { before, .. } = ambiguous.offset() {
        // `before` applied to the missing time lands after the gap's start; the transition
        // is the nearest one before that.
        if let Ok(shifted) = before.to_timestamp(civil)
            && let Some(transition) = zone.preceding(shifted).next()
        {
            return transition.timestamp();
        }
    }
    ambiguous
        .earlier()
        .or_else(|_| ambiguous.compatible())
        .unwrap_or(Timestamp::UNIX_EPOCH)
}

/// The local minute of the hour of `ts`.
fn local_minute(zone: &TimeZone, ts: Timestamp) -> i64 {
    let offset = zone.to_offset(ts).seconds() as i64;
    (ts.as_second() + offset).rem_euclid(3600) / 60
}

fn floor_to_minute(ts: Timestamp) -> Timestamp {
    Timestamp::from_second(ts.as_second().div_euclid(60) * 60).unwrap_or(ts)
}

fn latest_hourly(zone: &TimeZone, now: Timestamp, minute: u8) -> Option<Timestamp> {
    let mut at = floor_to_minute(now).as_second();
    // At most a few hours back: the offset can change under a non-whole-hour shift.
    for _ in 0..(3 * 60 + 60) {
        let ts = Timestamp::from_second(at).ok()?;
        if local_minute(zone, ts) == minute as i64 {
            return Some(ts);
        }
        at -= 60;
    }
    None
}

fn next_hourly(zone: &TimeZone, after: Timestamp, minute: u8) -> Option<Timestamp> {
    let mut at = floor_to_minute(after).as_second() + 60;
    for _ in 0..(3 * 60 + 60) {
        let ts = Timestamp::from_second(at).ok()?;
        if local_minute(zone, ts) == minute as i64 {
            return Some(ts);
        }
        at += 60;
    }
    None
}

/// `ts` as local wall time to the minute, `YYYY-MM-DD HH:MM` (what the web is told).
pub fn local_label(zone: &TimeZone, ts: Timestamp) -> String {
    let z = ts.to_zoned(zone.clone());
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}",
        z.year(),
        z.month(),
        z.day(),
        z.hour(),
        z.minute()
    )
}

/// The first line of what a scheduled run sends the bot, `[serpiff scheduled run · <due>]`
/// with `due` the local wall time of the occurrence (`YYYY-MM-DD HH:MM`). The web reads it, also
/// from a transcript after a restart, to fold the run's messages (docs/design.md §77). The one
/// place that makes it.
pub fn marker_line(due: &str) -> String {
    format!("[serpiff scheduled run · {due}]")
}

/// The text a scheduled run sends the bot (docs/design.md §77): the marker line, the owner's
/// prompt, and what the bot needs to know of a run nobody watches. `once_at` is the local time
/// of a `once` schedule (`YYYY-MM-DDTHH:MM`), whose run is said to be the only one.
pub fn run_prompt(due: &str, prompt: &str, once_at: Option<&str>) -> String {
    let mut text = format!(
        "{}\n{prompt}\n\n---\nserpiff sent this on a schedule; your owner is not watching this run. \
         Tools that change anything other than MEMORY.md and memory/ are denied in this run: do not \
         work around a denial, just say what you would have done. If there is nothing worth telling \
         your owner, end your reply with the single word NO_REPLY.",
        marker_line(due)
    );
    if let Some(at) = once_at {
        text.push_str(&format!(
            "\nYour owner asked for this to run once, at {}. This is that single run; it will not repeat.",
            at.replacen('T', " ", 1)
        ));
    }
    text
}

/// The system's time zone ("the Mac's region time"); UTC when it cannot be read.
pub fn system_zone() -> TimeZone {
    TimeZone::system()
}

/// A schedule's prompt, checked.
pub fn validate_prompt(prompt: &str) -> Result<String> {
    validate_schedule_prompt(prompt)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tz(name: &str) -> TimeZone {
        TimeZone::get(name).unwrap()
    }

    fn ts(s: &str) -> Timestamp {
        s.parse().unwrap()
    }

    fn timing(kind: ScheduleKind, minute: i64, hour: Option<i64>, weekday: Option<i64>) -> Timing {
        Timing::new(kind, Some(minute), hour, weekday, None).unwrap()
    }

    fn once(at: &str) -> Timing {
        Timing::new(ScheduleKind::Once, None, None, None, Some(at)).unwrap()
    }

    fn label(zone: &TimeZone, ts: Option<Timestamp>) -> String {
        ts.map(|t| local_label(zone, t))
            .unwrap_or_else(|| "none".into())
    }

    #[test]
    fn the_prompt_has_the_marker_the_owners_text_and_the_reminder() {
        let text = run_prompt("2026-11-28 09:00", "Check the PRs.\nThen the issues.", None);
        let mut lines = text.lines();
        assert_eq!(
            lines.next(),
            Some("[serpiff scheduled run · 2026-11-28 09:00]")
        );
        assert_eq!(lines.next(), Some("Check the PRs."));
        assert_eq!(lines.next(), Some("Then the issues."));
        assert_eq!(lines.next(), Some(""));
        assert_eq!(lines.next(), Some("---"));
        let reminder = lines.next().unwrap();
        assert!(reminder.starts_with("serpiff sent this on a schedule;"));
        assert!(reminder.ends_with("end your reply with the single word NO_REPLY."));
        assert_eq!(lines.next(), None);
        let once = run_prompt("2026-11-28 09:00", "x", Some("2026-11-28T09:00"));
        assert!(once.ends_with(
            "\nYour owner asked for this to run once, at 2026-11-28 09:00. This is that single run; it will not repeat."
        ));
        assert_eq!(marker_line("a"), "[serpiff scheduled run · a]");
    }

    #[test]
    fn the_shape_of_each_kind_is_checked() {
        use ScheduleKind::*;
        assert!(Timing::new(Hourly, Some(5), None, None, None).is_ok());
        assert!(Timing::new(Hourly, Some(60), None, None, None).is_err());
        assert!(Timing::new(Hourly, Some(-1), None, None, None).is_err());
        assert!(Timing::new(Hourly, None, None, None, None).is_err());
        assert!(Timing::new(Hourly, Some(5), Some(3), None, None).is_err());
        assert!(Timing::new(Daily, Some(5), Some(24), None, None).is_err());
        assert!(Timing::new(Daily, Some(5), None, None, None).is_err());
        assert!(Timing::new(Daily, Some(5), Some(23), Some(1), None).is_err());
        assert!(Timing::new(Daily, Some(5), Some(23), None, Some("2030-01-01T00:00")).is_err());
        assert!(Timing::new(Weekdays, Some(0), Some(9), None, None).is_ok());
        assert!(Timing::new(Weekly, Some(0), Some(9), Some(6), None).is_ok());
        assert!(Timing::new(Weekly, Some(0), Some(9), Some(7), None).is_err());
        assert!(Timing::new(Weekly, Some(0), Some(9), None, None).is_err());
        let o = Timing::new(Once, Some(30), None, None, Some("2030-01-02T03:04")).unwrap();
        // The minute is the one of `once_at`, whatever was given.
        assert_eq!(o.minute, 4);
        assert!(Timing::new(Once, None, Some(1), None, Some("2030-01-02T03:04")).is_err());
        assert!(Timing::new(Once, None, None, None, None).is_err());
        for bad in [
            "2030-01-02 03:04",
            "2030-01-02T03:04:00",
            "2030-1-2T3:4",
            "2030-13-02T03:04",
            "2030-02-30T03:04",
            "2030-01-02T24:00",
            "2030-01-02T03:04Z",
            "",
        ] {
            assert!(
                Timing::new(Once, None, None, None, Some(bad)).is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn a_once_schedule_must_be_in_the_next_year() {
        let zone = tz("Asia/Tokyo");
        let now = ts("2026-11-28T00:00:00Z");
        // 09:00 in Tokyo on the 28th is 00:00Z: not in the future.
        assert!(
            once("2026-11-28T09:00")
                .check_once_window(&zone, now)
                .is_err()
        );
        assert!(
            once("2026-11-28T09:01")
                .check_once_window(&zone, now)
                .is_ok()
        );
        assert!(
            once("2026-11-27T09:01")
                .check_once_window(&zone, now)
                .is_err()
        );
        assert!(
            once("2027-11-28T00:00")
                .check_once_window(&zone, now)
                .is_ok()
        );
        assert!(
            once("2027-12-05T00:00")
                .check_once_window(&zone, now)
                .is_err()
        );
        // Other kinds always pass.
        assert!(
            timing(ScheduleKind::Daily, 0, Some(0), None)
                .check_once_window(&zone, now)
                .is_ok()
        );
    }

    #[test]
    fn hourly_is_at_its_minute_every_hour() {
        let zone = tz("Asia/Tokyo");
        let t = timing(ScheduleKind::Hourly, 15, None, None);
        // 10:20 Tokyo.
        let now = ts("2026-11-28T01:20:30Z");
        assert_eq!(label(&zone, t.latest_due(&zone, now)), "2026-11-28 10:15");
        assert_eq!(label(&zone, t.next_due(&zone, now)), "2026-11-28 11:15");
        // Exactly on it: it is due now, and the next is an hour later.
        let on = ts("2026-11-28T01:15:00Z");
        assert_eq!(t.latest_due(&zone, on), Some(on));
        assert_eq!(label(&zone, t.next_due(&zone, on)), "2026-11-28 11:15");
        // One second before: the one before.
        let before = ts("2026-11-28T01:14:59Z");
        assert_eq!(
            label(&zone, t.latest_due(&zone, before)),
            "2026-11-28 09:15"
        );
        // Across midnight.
        let late = ts("2026-11-28T15:30:00Z");
        assert_eq!(label(&zone, t.next_due(&zone, late)), "2026-11-29 01:15");
    }

    #[test]
    fn hourly_follows_the_local_minute_of_a_half_hour_zone() {
        let zone = tz("Asia/Kolkata");
        let t = timing(ScheduleKind::Hourly, 0, None, None);
        // 12:00Z is 17:30 in Kolkata: the :00 of the local clock is :30 UTC.
        let now = ts("2026-11-28T12:00:00Z");
        assert_eq!(t.latest_due(&zone, now), Some(ts("2026-11-28T11:30:00Z")));
        assert_eq!(t.next_due(&zone, now), Some(ts("2026-11-28T12:30:00Z")));
    }

    #[test]
    fn hourly_in_a_repeated_hour_has_two_occurrences() {
        let zone = tz("America/New_York");
        let t = timing(ScheduleKind::Hourly, 30, None, None);
        // 2026-11-01: 01:00-02:00 happens twice (05:00Z-06:00Z EDT, then 06:00Z-07:00Z EST).
        let first = ts("2026-11-01T05:30:00Z");
        let second = ts("2026-11-01T06:30:00Z");
        assert_eq!(t.next_due(&zone, ts("2026-11-01T05:00:00Z")), Some(first));
        assert_eq!(t.next_due(&zone, first), Some(second));
        assert_eq!(
            t.latest_due(&zone, ts("2026-11-01T06:45:00Z")),
            Some(second)
        );
    }

    #[test]
    fn daily_runs_at_its_wall_time() {
        let zone = tz("Asia/Tokyo");
        let t = timing(ScheduleKind::Daily, 0, Some(9), None);
        // 08:59 Tokyo: yesterday's.
        let now = ts("2026-11-27T23:59:00Z");
        assert_eq!(label(&zone, t.latest_due(&zone, now)), "2026-11-27 09:00");
        assert_eq!(label(&zone, t.next_due(&zone, now)), "2026-11-28 09:00");
        // 09:00 on the dot.
        let on = ts("2026-11-28T00:00:00Z");
        assert_eq!(t.latest_due(&zone, on), Some(on));
        assert_eq!(label(&zone, t.next_due(&zone, on)), "2026-11-29 09:00");
        // Over a month end and a leap day.
        let feb = ts("2028-02-28T20:00:00Z");
        assert_eq!(label(&zone, t.next_due(&zone, feb)), "2028-02-29 09:00");
        assert_eq!(
            label(&zone, t.next_due(&zone, ts("2028-02-29T20:00:00Z"))),
            "2028-03-01 09:00"
        );
    }

    #[test]
    fn weekdays_skip_the_weekend() {
        let zone = tz("Asia/Tokyo");
        let t = timing(ScheduleKind::Weekdays, 30, Some(8), None);
        // Friday 2026-11-27 12:00 Tokyo.
        let fri = ts("2026-11-27T03:00:00Z");
        assert_eq!(label(&zone, t.latest_due(&zone, fri)), "2026-11-27 08:30");
        assert_eq!(label(&zone, t.next_due(&zone, fri)), "2026-11-30 08:30");
        // Sunday: the latest is Friday's.
        let sun = ts("2026-11-29T03:00:00Z");
        assert_eq!(label(&zone, t.latest_due(&zone, sun)), "2026-11-27 08:30");
        // Monday morning before it, and after it.
        assert_eq!(
            label(&zone, t.next_due(&zone, ts("2026-11-29T23:00:00Z"))),
            "2026-11-30 08:30"
        );
        assert_eq!(
            label(&zone, t.latest_due(&zone, ts("2026-11-30T00:00:00Z"))),
            "2026-11-30 08:30"
        );
    }

    #[test]
    fn weekly_runs_on_its_weekday_with_sunday_as_zero() {
        let zone = tz("Asia/Tokyo");
        // 2026-11-29 is a Sunday.
        let sunday = timing(ScheduleKind::Weekly, 0, Some(10), Some(0));
        let now = ts("2026-11-28T03:00:00Z");
        assert_eq!(
            label(&zone, sunday.next_due(&zone, now)),
            "2026-11-29 10:00"
        );
        assert_eq!(
            label(&zone, sunday.latest_due(&zone, now)),
            "2026-11-22 10:00"
        );
        let saturday = timing(ScheduleKind::Weekly, 0, Some(10), Some(6));
        assert_eq!(
            label(&zone, saturday.latest_due(&zone, now)),
            "2026-11-28 10:00"
        );
        // Right after the run, a week later.
        let after = ts("2026-11-28T01:00:01Z");
        assert_eq!(
            label(&zone, saturday.next_due(&zone, after)),
            "2026-12-05 10:00"
        );
        let monday = timing(ScheduleKind::Weekly, 5, Some(0), Some(1));
        assert_eq!(
            label(&zone, monday.next_due(&zone, now)),
            "2026-11-30 00:05"
        );
    }

    #[test]
    fn a_wall_time_in_the_spring_gap_runs_at_the_first_instant_after_it() {
        let zone = tz("America/New_York");
        // 2026-03-08: 02:00 EST jumps to 03:00 EDT (07:00Z). 02:30 does not exist.
        let t = timing(ScheduleKind::Daily, 30, Some(2), None);
        let at = t.next_due(&zone, ts("2026-03-08T00:00:00Z")).unwrap();
        assert_eq!(at, ts("2026-03-08T07:00:00Z"));
        assert_eq!(label(&zone, Some(at)), "2026-03-08 03:00");
        // The day before and the day after are at their wall time.
        assert_eq!(
            t.next_due(&zone, ts("2026-03-07T12:00:00Z")),
            Some(ts("2026-03-08T07:00:00Z"))
        );
        assert_eq!(t.next_due(&zone, at), Some(ts("2026-03-09T06:30:00Z")));
        assert_eq!(t.latest_due(&zone, ts("2026-03-08T12:00:00Z")), Some(at));
        // A time that exists (01:30) is untouched, 03:30 too.
        let early = timing(ScheduleKind::Daily, 30, Some(1), None);
        assert_eq!(
            early.next_due(&zone, ts("2026-03-08T00:00:00Z")),
            Some(ts("2026-03-08T06:30:00Z"))
        );
    }

    #[test]
    fn berlin_spring_gap_and_autumn_overlap() {
        let zone = tz("Europe/Berlin");
        // 2026-03-29: 02:00 CET jumps to 03:00 CEST (01:00Z).
        let gap = timing(ScheduleKind::Daily, 15, Some(2), None);
        assert_eq!(
            gap.next_due(&zone, ts("2026-03-28T12:00:00Z")),
            Some(ts("2026-03-29T01:00:00Z"))
        );
        // 2026-10-25: 03:00 CEST goes back to 02:00 CET; 02:30 happens at 00:30Z and 01:30Z.
        let amb = timing(ScheduleKind::Daily, 30, Some(2), None);
        let first = ts("2026-10-25T00:30:00Z");
        assert_eq!(amb.next_due(&zone, ts("2026-10-24T12:00:00Z")), Some(first));
        // Once, at the earlier instant: the later one is not an occurrence.
        assert_eq!(amb.next_due(&zone, first), Some(ts("2026-10-26T01:30:00Z")));
        assert_eq!(
            amb.latest_due(&zone, ts("2026-10-25T01:45:00Z")),
            Some(first)
        );
    }

    #[test]
    fn new_york_fall_back_runs_a_repeated_time_once_at_the_earlier_instant() {
        let zone = tz("America/New_York");
        let t = timing(ScheduleKind::Daily, 30, Some(1), None);
        let first = ts("2026-11-01T05:30:00Z");
        assert_eq!(t.next_due(&zone, ts("2026-10-31T12:00:00Z")), Some(first));
        assert_eq!(t.next_due(&zone, first), Some(ts("2026-11-02T06:30:00Z")));
    }

    #[test]
    fn a_weekly_schedule_keeps_its_wall_time_across_dst() {
        let zone = tz("America/New_York");
        // Sunday 2026-03-08 at 12:00 local; the clocks went forward that night.
        let t = timing(ScheduleKind::Weekly, 0, Some(12), Some(0));
        assert_eq!(
            t.next_due(&zone, ts("2026-03-01T18:00:01Z")),
            Some(ts("2026-03-08T16:00:00Z"))
        );
        assert_eq!(
            t.next_due(&zone, ts("2026-03-08T16:00:00Z")),
            Some(ts("2026-03-15T16:00:00Z"))
        );
    }

    #[test]
    fn once_is_due_only_at_or_after_its_time() {
        let zone = tz("Asia/Tokyo");
        let t = once("2026-11-28T09:00");
        let at = ts("2026-11-28T00:00:00Z");
        assert_eq!(t.latest_due(&zone, ts("2026-11-27T23:59:59Z")), None);
        assert_eq!(t.latest_due(&zone, at), Some(at));
        assert_eq!(t.latest_due(&zone, ts("2030-01-01T00:00:00Z")), Some(at));
        assert_eq!(t.next_due(&zone, ts("2026-11-27T00:00:00Z")), Some(at));
        assert_eq!(t.next_due(&zone, at), None);
    }

    #[test]
    fn the_grace_is_an_hour_for_hourly_and_twelve_hours_for_the_rest() {
        assert_eq!(
            timing(ScheduleKind::Hourly, 0, None, None).grace(),
            Duration::from_secs(3600)
        );
        for kind in [ScheduleKind::Daily, ScheduleKind::Weekdays] {
            assert_eq!(
                timing(kind, 0, Some(1), None).grace(),
                Duration::from_secs(12 * 3600)
            );
        }
        assert_eq!(
            timing(ScheduleKind::Weekly, 0, Some(1), Some(1)).grace(),
            Duration::from_secs(12 * 3600)
        );
        assert_eq!(
            once("2030-01-01T00:00").grace(),
            Duration::from_secs(12 * 3600)
        );
    }

    #[test]
    fn latest_due_never_exceeds_now_and_next_due_is_after() {
        let zone = tz("America/New_York");
        let timings = [
            timing(ScheduleKind::Hourly, 59, None, None),
            timing(ScheduleKind::Daily, 30, Some(2), None),
            timing(ScheduleKind::Weekdays, 0, Some(23), None),
            timing(ScheduleKind::Weekly, 59, Some(23), Some(3)),
        ];
        let mut now = ts("2026-02-27T00:00:00Z");
        for _ in 0..400 {
            for t in &timings {
                if let Some(d) = t.latest_due(&zone, now) {
                    assert!(d <= now, "{t:?} {now}");
                    // Nothing in between.
                    let next = t.next_due(&zone, d).unwrap();
                    assert!(next > now || next > d, "{t:?} {now}");
                    assert!(next > d);
                    if next <= now {
                        panic!("latest_due missed {next} for {t:?} at {now}");
                    }
                }
                let n = t.next_due(&zone, now).unwrap();
                assert!(n > now);
            }
            now = now
                .checked_add(SignedDuration::from_mins(7 * 60 + 13))
                .unwrap();
        }
    }
}
