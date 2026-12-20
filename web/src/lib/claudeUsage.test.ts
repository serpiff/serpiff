import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import { formatRemaining, usageLevel, usagePercent, usageWindowName } from './claudeUsage';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe('formatRemaining', () => {
  it('is days and hours from a day', () => {
    expect(formatRemaining(5 * DAY + 3 * HOUR + 59 * MIN)).toBe('5d 3h');
    expect(formatRemaining(DAY)).toBe('1d 0h');
  });
  it('is hours and minutes from an hour', () => {
    expect(formatRemaining(2 * HOUR + 10 * MIN)).toBe('2h 10m');
    expect(formatRemaining(DAY - 1)).toBe('23h 59m');
  });
  it('is minutes from a minute', () => {
    expect(formatRemaining(10 * MIN + 30_000)).toBe('10m');
    expect(formatRemaining(HOUR - 1)).toBe('59m');
  });
  it('is <1m under a minute', () => {
    expect(formatRemaining(MIN - 1)).toBe('<1m');
    expect(formatRemaining(0)).toBe('<1m');
  });
});

describe('usagePercent', () => {
  it('rounds and clamps', () => {
    expect(usagePercent(0.124)).toBe(12);
    expect(usagePercent(0.125)).toBe(13);
    expect(usagePercent(1.4)).toBe(100);
    expect(usagePercent(-0.2)).toBe(0);
    expect(usagePercent(Number.NaN)).toBe(0);
  });
});

describe('usageLevel', () => {
  it('is danger when rejected, warn from 80% or allowed_warning, else normal', () => {
    expect(usageLevel(12, 'allowed')).toBe('normal');
    expect(usageLevel(79, 'allowed')).toBe('normal');
    expect(usageLevel(80, 'allowed')).toBe('warn');
    expect(usageLevel(10, 'allowed_warning')).toBe('warn');
    expect(usageLevel(10, 'rejected')).toBe('danger');
    expect(usageLevel(95, 'rejected')).toBe('danger');
  });
});

describe('usageWindowName', () => {
  it('words the known names and keeps others as they came', () => {
    const en = translator('en');
    const ja = translator('ja');
    expect(usageWindowName('five_hour', en)).toBe('5h');
    expect(usageWindowName('seven_day', en)).toBe('1w');
    expect(usageWindowName('seven_day', ja)).toBe('1w');
    expect(usageWindowName('seven_day_overage_included', ja)).toBe('Fable');
    expect(usageWindowName('seven_day_opus', en)).toBe('Opus');
    expect(usageWindowName('seven_day_sonnet', en)).toBe('Sonnet');
    expect(usageWindowName('thirty_day_x', en)).toBe('thirty_day_x');
  });
});
