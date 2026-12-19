// A small, pure "how long ago" formatter for a `ThreadComment.created_at`
// timestamp (M4 段階 4b, docs/design.md §16 "スレッド" — the mock's own
// "· 2h ago" next to an author's login). Framework-free like every other
// `lib/*.ts` helper here, so `ThreadCard.tsx` only has to call it. The words
// come from the dictionary (`time.*`, docs/design.md §44 "日付と数値").

import type { T } from '../i18n';

/** Below this many ms since `created_at`, reads as "just now" rather than
 * "0m ago" — nothing meaningful has happened in under a minute. */
const JUST_NOW_MS = 60_000;
export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
/** Past this many days, this switches to the plain `YYYY-MM-DD` date rather
 * than an ever-growing "Nd ago" — a month is long enough that "how many
 * days ago" stops being a useful unit for a reviewer skimming a thread. */
const DAY_FORMAT_LIMIT = 30;

/**
 * `iso` (a `ThreadComment.created_at`, ISO 8601 from GitHub) relative to
 * `now` (defaults to the real current time; a caller passes an explicit
 * `now` only in tests, for a deterministic answer), worded by `t`: `just now` (< 1 minute),
 * `Nm ago` (< 1 hour), `Nh ago` (< 1 day), `Nd ago` (< {@link DAY_FORMAT_LIMIT}
 * days), else the plain date `YYYY-MM-DD` (`iso`'s own UTC date, not
 * adjusted to the viewer's local time zone — consistent regardless of where
 * this renders, same convention as every other timestamp this app shows
 * verbatim). An unparseable `iso` (defensive; the server never actually
 * sends one) falls back to the empty string rather than "NaNm ago".
 */
export function relativeTime(iso: string, t: T, now: Date = new Date()): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const diffMs = now.getTime() - then;
  if (diffMs < JUST_NOW_MS) return t('time.justNow');
  if (diffMs < HOUR_MS) return t('time.minutesAgo', { n: Math.floor(diffMs / MINUTE_MS) });
  if (diffMs < DAY_MS) return t('time.hoursAgo', { n: Math.floor(diffMs / HOUR_MS) });
  if (diffMs < DAY_FORMAT_LIMIT * DAY_MS) return t('time.daysAgo', { n: Math.floor(diffMs / DAY_MS) });
  return iso.slice(0, 10);
}
