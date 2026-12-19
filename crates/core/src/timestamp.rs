//! A small RFC 3339 parser for comparing instants (docs/design.md §34
//! 「Dismiss と新規」). The review-request marks compare GitHub's
//! `2026-10-08T12:00:00Z` with `sessions.created_at`
//! (`2026-10-08T12:00:00.123Z`, `store::NOW_SQL`); as text the `.123Z` sorts
//! BEFORE the `Z` (`.` < `Z`), so the values are compared as instants. Hand
//! written (no `chrono` / `time` dependency) because this is the only place
//! that needs it.

/// Unix seconds as `YYYY-MM-DDTHH:MM:SSZ` (UTC).
pub fn format_rfc3339(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// Nanoseconds since the Unix epoch of an RFC 3339 timestamp
/// (`YYYY-MM-DDTHH:MM:SS[.fraction](Z|±HH:MM)`), or `None` when `s` is not
/// one (including an out-of-range field such as month 13 or Feb 30). A
/// fraction longer than 9 digits is truncated; a leap second (`:60`) counts
/// as the first instant of the next minute.
pub fn parse_rfc3339_nanos(s: &str) -> Option<i128> {
    let b = s.as_bytes();
    let digits = |from: usize, len: usize| -> Option<i64> {
        let part = b.get(from..from + len)?;
        if !part.iter().all(u8::is_ascii_digit) {
            return None;
        }
        std::str::from_utf8(part).ok()?.parse().ok()
    };
    let sep = |at: usize, allowed: &[u8]| b.get(at).is_some_and(|c| allowed.contains(c));

    let year = digits(0, 4)?;
    if !sep(4, b"-") {
        return None;
    }
    let month = digits(5, 2)?;
    if !sep(7, b"-") {
        return None;
    }
    let day = digits(8, 2)?;
    if !sep(10, b"Tt") {
        return None;
    }
    let hour = digits(11, 2)?;
    if !sep(13, b":") {
        return None;
    }
    let minute = digits(14, 2)?;
    if !sep(16, b":") {
        return None;
    }
    let second = digits(17, 2)?;
    let mut pos = 19;

    let mut nanos: i128 = 0;
    if sep(pos, b".") {
        pos += 1;
        let start = pos;
        while b.get(pos).is_some_and(u8::is_ascii_digit) {
            pos += 1;
        }
        if pos == start {
            return None;
        }
        let mut fraction = s[start..pos].to_string();
        fraction.truncate(9);
        while fraction.len() < 9 {
            fraction.push('0');
        }
        nanos = fraction.parse().ok()?;
    }

    let offset_seconds: i64 = match b.get(pos)? {
        b'Z' | b'z' => {
            pos += 1;
            0
        }
        sign @ (b'+' | b'-') => {
            let h = digits(pos + 1, 2)?;
            if !sep(pos + 3, b":") {
                return None;
            }
            let m = digits(pos + 4, 2)?;
            if h > 23 || m > 59 {
                return None;
            }
            pos += 6;
            let total = h * 3600 + m * 60;
            if *sign == b'+' { total } else { -total }
        }
        _ => return None,
    };
    if pos != b.len() {
        return None;
    }

    if !(1..=12).contains(&month) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days_in_month = match month {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    if day < 1 || day > days_in_month {
        return None;
    }

    // Days from civil (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;

    let seconds = days * 86_400 + hour * 3600 + minute * 60 + second - offset_seconds;
    Some(i128::from(seconds) * 1_000_000_000 + nanos)
}

/// Whether `a` is at or after `b` as instants. `false` when either does not
/// parse: an unreadable value counts as "no record", which shows a request as
/// new rather than hiding it (docs/design.md §34).
pub fn is_at_or_after(a: &str, b: &str) -> bool {
    match (parse_rfc3339_nanos(a), parse_rfc3339_nanos(b)) {
        (Some(a), Some(b)) => a >= b,
        _ => false,
    }
}

/// The later of two timestamps as the original string; the one that parses
/// when only one does; `b` when neither does. Used to keep the newer of a
/// stored and an incoming value.
pub fn later<'a>(a: &'a str, b: &'a str) -> &'a str {
    match (parse_rfc3339_nanos(a), parse_rfc3339_nanos(b)) {
        (Some(x), Some(y)) => {
            if x > y {
                a
            } else {
                b
            }
        }
        (Some(_), None) => a,
        _ => b,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_format_as_rfc3339() {
        assert_eq!(format_rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_rfc3339(1_791_331_200), "2026-10-07T00:00:00Z");
        assert_eq!(format_rfc3339(1_709_210_096), "2024-02-29T12:34:56Z");
    }

    #[test]
    fn parses_known_instants() {
        assert_eq!(parse_rfc3339_nanos("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_rfc3339_nanos("2000-03-01T00:00:00Z"),
            Some(951_868_800 * 1_000_000_000)
        );
        assert_eq!(
            parse_rfc3339_nanos("2026-10-08T12:00:00.123Z"),
            Some(1_791_460_800_123_000_000)
        );
    }

    #[test]
    fn fraction_and_offset_are_honoured() {
        let z = parse_rfc3339_nanos("2026-10-08T12:00:00Z").expect("z");
        assert_eq!(parse_rfc3339_nanos("2026-10-08T21:00:00+09:00"), Some(z));
        assert_eq!(parse_rfc3339_nanos("2026-10-08T07:30:00-04:30"), Some(z));
        assert_eq!(
            parse_rfc3339_nanos("2026-10-08T12:00:00.0000000009Z"),
            Some(z)
        );
        assert_eq!(
            parse_rfc3339_nanos("2026-10-08T12:00:00.5Z"),
            Some(z + 500_000_000)
        );
        assert_eq!(parse_rfc3339_nanos("2026-10-08t12:00:00z"), Some(z));
    }

    #[test]
    fn rejects_malformed_values() {
        for bad in [
            "",
            "garbage",
            "2026-10-08",
            "2026-10-08T12:00:00",
            "2026-10-08T12:00:00.Z",
            "2026-10-08T12:00:00+0900",
            "2026-13-08T12:00:00Z",
            "2026-02-30T12:00:00Z",
            "2026-10-08T24:00:00Z",
            "2026-10-08T12:60:00Z",
            "2026-10-08T12:00:00Zjunk",
            "2026-10-08 12:00:00Z",
            "2026-10-08T12:00:00+24:00",
        ] {
            assert_eq!(parse_rfc3339_nanos(bad), None, "{bad:?}");
        }
        assert!(parse_rfc3339_nanos("2024-02-29T00:00:00Z").is_some());
        assert_eq!(parse_rfc3339_nanos("2026-02-29T00:00:00Z"), None);
    }

    #[test]
    fn compares_as_instants_not_text() {
        // As text ".123Z" < "Z", but 12:00:00.123 is later than 12:00:00.
        assert!(is_at_or_after(
            "2026-10-08T12:00:00.123Z",
            "2026-10-08T12:00:00Z"
        ));
        assert!(!is_at_or_after(
            "2026-10-08T12:00:00Z",
            "2026-10-08T12:00:00.123Z"
        ));
        assert!(is_at_or_after(
            "2026-10-08T12:00:00Z",
            "2026-10-08T21:00:00+09:00"
        ));
        assert!(!is_at_or_after("nope", "2026-10-08T12:00:00Z"));
        assert!(!is_at_or_after("2026-10-08T12:00:00Z", "nope"));
    }

    #[test]
    fn later_keeps_the_newer_and_prefers_a_parsable_one() {
        let (a, b) = ("2026-10-08T12:00:00.123Z", "2026-10-08T12:00:00Z");
        assert_eq!(later(a, b), a);
        assert_eq!(later(b, a), a);
        assert_eq!(later("bad", b), b);
        assert_eq!(later(b, "bad"), b);
    }
}
