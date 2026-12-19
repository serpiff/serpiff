// The Claude plan's usage windows (docs/design.md §60 「画面」): pure helpers for the Develop footer.
// The words come from the dictionary (`usage.*`, §44).

import type { T } from '../i18n';
import type { Key } from '../i18n/en';
import { DAY_MS, HOUR_MS, MINUTE_MS } from './relativeTime';

/** The label of a window: `five_hour` → `5h`, `seven_day` → `1w`, `seven_day_overage_included` →
 * `Fable`, `seven_day_opus` → `Opus`, `seven_day_sonnet` → `Sonnet`; a name not known yet stays as it came. */
export function usageWindowName(key: string, t: T): string {
  const known: Record<string, Key> = {
    five_hour: 'usage.name.fiveHour',
    seven_day: 'usage.name.sevenDay',
    seven_day_overage_included: 'usage.name.fable',
    seven_day_opus: 'usage.name.opus',
    seven_day_sonnet: 'usage.name.sonnet',
  };
  const id = known[key];
  return id === undefined ? key : t(id);
}

/** `Math.round(utilization * 100)`, kept within 0 to 100 (a value that is not a number counts as 0). */
export function usagePercent(utilization: number): number {
  if (!Number.isFinite(utilization)) return 0;
  return Math.min(100, Math.max(0, Math.round(utilization * 100)));
}

/** The time until `resetsAt`: `5d 3h` from a day, `2h 10m` from an hour, `10m` from a minute, else `<1m`.
 * `ms` is not negative (a window that is past is not asked). */
export function formatRemaining(ms: number): string {
  if (ms >= DAY_MS) return `${Math.floor(ms / DAY_MS)}d ${Math.floor((ms % DAY_MS) / HOUR_MS)}h`;
  if (ms >= HOUR_MS) return `${Math.floor(ms / HOUR_MS)}h ${Math.floor((ms % HOUR_MS) / MINUTE_MS)}m`;
  if (ms >= MINUTE_MS) return `${Math.floor(ms / MINUTE_MS)}m`;
  return '<1m';
}

export type UsageLevel = 'normal' | 'warn' | 'danger';

/** The color of the bar and the number: `rejected` is danger, 80% or more or `allowed_warning` is warn, else normal. */
export function usageLevel(percent: number, status: string): UsageLevel {
  if (status === 'rejected') return 'danger';
  if (percent >= 80 || status === 'allowed_warning') return 'warn';
  return 'normal';
}
