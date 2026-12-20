// What the Schedules dialog says (docs/design.md §77): the timing in words in both languages, the outcome and the reason, and the form's body.

import { describe, expect, it } from 'vitest';

import type { BotSchedule } from '../api/types';
import { translator } from '../i18n';
import { emptyScheduleForm, onceBounds, onceDateBounds, failureReasonText, formOfSchedule, outcomeText, promptHead, scheduleBodyOf, timingText, whenText } from './schedules';

const en = translator('en');
const ja = translator('ja');

const at = (patch: Partial<BotSchedule>) => ({ kind: 'daily' as const, minute: 0, hour: 9, weekday: null, once_at: null, ...patch });

describe('timingText', () => {
  it('words each kind in Japanese', () => {
    expect(timingText(at({ kind: 'hourly', minute: 15, hour: null }), ja, 'ja')).toBe('毎時:15');
    expect(timingText(at({}), ja, 'ja')).toBe('毎日9:00');
    expect(timingText(at({ kind: 'weekdays' }), ja, 'ja')).toBe('平日9:00');
    expect(timingText(at({ kind: 'weekly', weekday: 1, minute: 5, hour: 18 }), ja, 'ja')).toBe('毎週月曜18:05');
    expect(timingText(at({ kind: 'once', hour: null, minute: 0, once_at: '2026-11-30T09:00' }), ja, 'ja')).toBe('1回だけ11/30 9:00');
  });
  it('words each kind in English', () => {
    expect(timingText(at({ kind: 'hourly', minute: 5, hour: null }), en, 'en')).toBe('Hourly at :05');
    expect(timingText(at({}), en, 'en')).toBe('Daily 9:00');
    expect(timingText(at({ kind: 'weekdays', hour: 0, minute: 30 }), en, 'en')).toBe('Weekdays 0:30');
    expect(timingText(at({ kind: 'weekly', weekday: 0 }), en, 'en')).toBe('Every Sunday 9:00');
    expect(timingText(at({ kind: 'once', hour: null, once_at: '2026-11-30T09:00' }), en, 'en')).toBe('Once, Nov 30 9:00');
    expect(timingText(at({ kind: 'once', hour: null, once_at: '2027-01-02T09:00' }), en, 'en', new Date(2026, 10, 28))).toBe('Once, Jan 2, 2027 9:00');
    expect(timingText(at({ kind: 'once', hour: null, once_at: '2027-01-02T09:00' }), en, 'ja', new Date(2026, 10, 28))).toBe('Once, 2027/1/2 9:00');
  });
});

describe('whenText', () => {
  const now = new Date(2026, 10, 28, 12, 0);
  it('is the clock alone for today and the date with it for another day', () => {
    expect(whenText('2026-11-28 09:05', now, 'ja')).toBe('9:05');
    expect(whenText('2026-11-29 09:05', now, 'ja')).toBe('11/29 9:05');
    expect(whenText('2026-11-29 09:05', now, 'en')).toBe('Nov 29 9:05');
    expect(whenText('not a time', now, 'en')).toBe('not a time');
  });
  it('adds the year when it is not this year', () => {
    expect(whenText('2025-11-27 09:05', now, 'ja')).toBe('2025/11/27 9:05');
    expect(whenText('2025-11-27 09:05', now, 'en')).toBe('Nov 27, 2025 9:05');
    expect(whenText('2027-01-02 09:05', now, 'en')).toBe('Jan 2, 2027 9:05');
  });
});

describe('failure reasons', () => {
  it('words the known ones, keeps the detail of an exit, and shows the rest as it is', () => {
    expect(failureReasonText('timeout', ja)).toBe('時間切れ');
    expect(failureReasonText('stopped', en)).toBe('stopped');
    expect(failureReasonText('exited: code 1', en)).toBe('the process exited (code 1)');
    expect(failureReasonText('exited: code 1', ja)).toBe('プロセスが終了（code 1）');
    expect(failureReasonText('exited', en)).toBe('the process exited');
    expect(failureReasonText('exited', ja)).toBe('プロセスが終了');
    expect(failureReasonText('bot_folder_missing', ja)).toBe('botのフォルダが無い');
    expect(failureReasonText('Credit balance is too low', en)).toBe('Credit balance is too low');
    expect(failureReasonText(null, en)).toBe('no reason given');
  });
  it('words the outcomes', () => {
    expect(outcomeText({ outcome: null, reason: null }, ja)).toBe('実行中');
    expect(outcomeText({ outcome: 'no_reply', reason: null }, ja)).toBe('報告なし');
    expect(outcomeText({ outcome: 'failed', reason: 'timeout' }, ja)).toBe('失敗（時間切れ）');
    expect(outcomeText({ outcome: 'skipped_busy', reason: null }, en)).toBe('Skipped (the bot was busy)');
  });
});

describe('promptHead', () => {
  it('is the first line, cut with an ellipsis', () => {
    expect(promptHead('\n  first\nsecond')).toBe('first');
    expect(promptHead('a'.repeat(100), 10)).toBe(`${'a'.repeat(9)}…`);
  });
});

describe('the form', () => {
  it('sends the fields of the kind only', () => {
    const now = new Date(2026, 10, 28, 12, 0);
    const f = { ...emptyScheduleForm(now), prompt: ' Do it ' };
    expect(scheduleBodyOf({ ...f, kind: 'daily', time: '07:05' }, en, now)).toEqual({ body: { kind: 'daily', hour: 7, minute: 5, prompt: 'Do it' } });
    expect(scheduleBodyOf({ ...f, kind: 'weekly', weekday: '0' }, en, now)).toEqual({ body: { kind: 'weekly', hour: 9, minute: 0, weekday: 0, prompt: 'Do it' } });
    expect(scheduleBodyOf({ ...f, kind: 'hourly', minute: '59' }, en, now)).toEqual({ body: { kind: 'hourly', minute: 59, prompt: 'Do it' } });
    expect(scheduleBodyOf({ ...f, kind: 'once', onceDate: '2026-11-30', onceTime: '09:00' }, en, now)).toEqual({ body: { kind: 'once', once_at: '2026-11-30T09:00', prompt: 'Do it' } });
  });
  it('says what is wrong with the timing first, then the prompt', () => {
    const f = { ...emptyScheduleForm(), prompt: '' };
    expect(scheduleBodyOf({ ...f, kind: 'hourly', minute: '60' }, en)).toEqual({ problem: 'Enter a minute from 0 to 59.', field: 'timing' });
    expect(scheduleBodyOf({ ...f, kind: 'hourly', minute: '' }, en)).toMatchObject({ field: 'timing' });
    expect(scheduleBodyOf({ ...f, kind: 'daily', time: '' }, en)).toMatchObject({ field: 'timing' });
    expect(scheduleBodyOf({ ...f, kind: 'once', onceDate: '' }, en)).toMatchObject({ field: 'timing' });
    expect(scheduleBodyOf(f, en)).toEqual({ problem: 'Enter what to send.', field: 'prompt' });
  });
  it('defaults a new once to the next whole hour, the others to 9:00', () => {
    expect(emptyScheduleForm(new Date(2026, 10, 28, 15, 47))).toMatchObject({ kind: 'daily', time: '09:00', minute: '0', onceDate: '2026-11-28', onceTime: '16:00' });
    expect(emptyScheduleForm(new Date(2026, 10, 28, 23, 10))).toMatchObject({ onceDate: '2026-11-29', onceTime: '00:00' });
    expect(emptyScheduleForm(new Date(2026, 10, 28, 16, 0))).toMatchObject({ onceTime: '17:00' });
  });
  it('fills a once edit from its date and time', () => {
    const s = { id: 1, kind: 'once', minute: 5, hour: null, weekday: null, once_at: '2026-11-30T18:05', prompt: 'p', enabled: true, consecutive_failures: 0, next_due: null, running: false, last_run: null } satisfies BotSchedule;
    expect(formOfSchedule(s)).toMatchObject({ kind: 'once', onceDate: '2026-11-30', onceTime: '18:05' });
  });
  it('starts an edit from the schedule', () => {
    const s = { id: 1, kind: 'weekly', minute: 5, hour: 18, weekday: 2, once_at: null, prompt: 'p', enabled: true, consecutive_failures: 0, next_due: null, running: false, last_run: null } satisfies BotSchedule;
    expect(formOfSchedule(s)).toMatchObject({ kind: 'weekly', time: '18:05', weekday: '2', prompt: 'p' });
  });
});

describe('the window of a once', () => {
  const now = new Date(2026, 10, 28, 12, 30, 20);
  const f = { ...emptyScheduleForm(), kind: 'once' as const, prompt: 'x' };
  it('has date bounds of today and a year on', () => {
    expect(onceDateBounds(now)).toEqual({ min: '2026-11-28', max: '2027-11-28' });
  });
  it('is from the next whole minute to a year after it', () => {
    expect(onceBounds(now)).toEqual({ min: '2026-11-28T12:31', max: '2027-11-28T12:31' });
  });
  it('refuses a past time and one beyond a year, each in its own words', () => {
    expect(scheduleBodyOf({ ...f, onceDate: '2026-11-28', onceTime: '12:30' }, en, now)).toEqual({ problem: 'Pick a time in the future.', field: 'timing' });
    expect(scheduleBodyOf({ ...f, onceDate: '2027-11-28', onceTime: '12:32' }, ja, now)).toEqual({ problem: '1年以内の日時を選んでください。', field: 'timing' });
    expect(scheduleBodyOf({ ...f, onceDate: '2020-01-01', onceTime: '09:00' }, ja, now)).toEqual({ problem: '過去の日時は選べません。', field: 'timing' });
  });
  it('takes the edges', () => {
    expect(scheduleBodyOf({ ...f, onceDate: '2026-11-28', onceTime: '12:31' }, en, now)).toHaveProperty('body');
    expect(scheduleBodyOf({ ...f, onceDate: '2027-11-28', onceTime: '12:31' }, en, now)).toHaveProperty('body');
  });
  it('does not check a time left as it was while editing', () => {
    expect(scheduleBodyOf({ ...f, onceDate: '2020-01-01', onceTime: '09:00' }, en, now, '2020-01-01T09:00')).toHaveProperty('body');
    expect(scheduleBodyOf({ ...f, onceDate: '2020-01-01', onceTime: '09:01' }, en, now, '2020-01-01T09:00')).toMatchObject({ field: 'timing' });
  });
});
