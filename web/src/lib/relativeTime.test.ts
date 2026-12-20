import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import { relativeTime } from './relativeTime';

const en = translator('en');
const ja = translator('ja');

const NOW = new Date('2026-09-21T12:00:00.000Z');

function isoMinutesAgo(minutes: number): string {
  return new Date(NOW.getTime() - minutes * 60_000).toISOString();
}

describe('relativeTime', () => {
  it('reads "just now" for anything under a minute', () => {
    expect(relativeTime(NOW.toISOString(), en, NOW)).toBe('just now');
    expect(relativeTime(isoMinutesAgo(0.5), en, NOW)).toBe('just now');
  });

  it('reads "Nm ago" under an hour', () => {
    expect(relativeTime(isoMinutesAgo(1), en, NOW)).toBe('1m ago');
    expect(relativeTime(isoMinutesAgo(59), en, NOW)).toBe('59m ago');
  });

  it('reads "Nh ago" under a day', () => {
    expect(relativeTime(isoMinutesAgo(60), en, NOW)).toBe('1h ago');
    expect(relativeTime(isoMinutesAgo(23 * 60), en, NOW)).toBe('23h ago');
  });

  it('reads "Nd ago" under the day-format limit', () => {
    expect(relativeTime(isoMinutesAgo(24 * 60), en, NOW)).toBe('1d ago');
    expect(relativeTime(isoMinutesAgo(29 * 24 * 60), en, NOW)).toBe('29d ago');
  });

  it('falls back to the plain date past the day-format limit', () => {
    const iso = isoMinutesAgo(31 * 24 * 60);
    expect(relativeTime(iso, en, NOW)).toBe(iso.slice(0, 10));
  });

  it('returns the empty string for an unparseable timestamp', () => {
    expect(relativeTime('not-a-date', en, NOW)).toBe('');
  });

  it('reads "just now" for a timestamp in the future (clock skew) rather than a negative duration', () => {
    // `diffMs` goes negative, which is `< JUST_NOW_MS` same as any small
    // positive value — never "-5m ago".
    expect(relativeTime(isoMinutesAgo(-5), en, NOW)).toBe('just now');
    expect(relativeTime(isoMinutesAgo(-24 * 60), en, NOW)).toBe('just now');
  });
});

describe('relativeTime in Japanese', () => {
  it('words each range from the ja dictionary', () => {
    expect(relativeTime(NOW.toISOString(), ja, NOW)).toBe('たった今');
    expect(relativeTime(isoMinutesAgo(5), ja, NOW)).toBe('5分前');
    expect(relativeTime(isoMinutesAgo(120), ja, NOW)).toBe('2時間前');
    expect(relativeTime(isoMinutesAgo(3 * 24 * 60), ja, NOW)).toBe('3日前');
  });

  it('keeps the plain date past the day limit', () => {
    const iso = isoMinutesAgo(45 * 24 * 60);
    expect(relativeTime(iso, ja, NOW)).toBe(iso.slice(0, 10));
  });
});
