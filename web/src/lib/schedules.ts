// What the Schedules dialog and the chat's scheduled-run lines say (docs/design.md §77): the timing in words, the outcome and the failure
// reason in words, the form's body and its check. Pure, so the dialog, the chat and their tests share it.

import { ApiError } from '../api/client';
import type { BotSchedule, ScheduleBody, ScheduleKind, ScheduleOutcome, ScheduleRun } from '../api/types';
import type { Key } from '../i18n/en';
import type { Lang, T } from '../i18n';
import { BOT_PURPOSE_MAX, botPurposeLength } from './bots';

/** 10 schedules for a bot (the server refuses the 11th with 409 `too_many_schedules`). */
export const SCHEDULES_MAX = 10;
/** The prompt is 1 to 1000 characters, checked as a bot's Purpose is (§76); the count shows from here. */
export const SCHEDULE_PROMPT_MAX = BOT_PURPOSE_MAX;
export const SCHEDULE_PROMPT_COUNT_FROM = 800;

export const SCHEDULE_KINDS: readonly ScheduleKind[] = ['hourly', 'daily', 'weekdays', 'weekly', 'once'];

const WEEKDAY_KEYS = ['schedules.weekday.0', 'schedules.weekday.1', 'schedules.weekday.2', 'schedules.weekday.3', 'schedules.weekday.4', 'schedules.weekday.5', 'schedules.weekday.6'] as const satisfies readonly Key[];

export function weekdayName(weekday: number, t: T): string {
  return t(WEEKDAY_KEYS[((weekday % 7) + 7) % 7]);
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** `9:00`: the hour is not padded, the minute is. */
export function clock(hour: number, minute: number): string {
  return `${hour}:${pad2(minute)}`;
}

/** The parts of a local `YYYY-MM-DD HH:MM` or `YYYY-MM-DDTHH:MM`, `null` for anything else. */
export function parseLocal(text: string): { year: number; month: number; day: number; hour: number; minute: number } | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)$/.exec(text);
  if (m === null) return null;
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]), hour: Number(m[4]), minute: Number(m[5]) };
}

/** The parts of a local time (`parseLocal` and `localParts` make them). */
export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/** The local time `d` shows, to the minute. */
export function localParts(d: Date): LocalParts {
  return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes() };
}

export const shortMonth = (month: number) => new Date(2000, month - 1, 1).toLocaleString('en', { month: 'short' });

/** `p` as a person reads it next to `now`: the clock alone for today (`9:00`), with the date for another day (`11/27 9:00`, `Nov 27 9:00`), with the year too for another year (`2025/11/27 9:00`, `Nov 27, 2025 9:00`). */
export function whenOfParts(p: LocalParts, now: Date, lang: Lang | string): string {
  const time = clock(p.hour, p.minute);
  if (p.year === now.getFullYear() && p.month === now.getMonth() + 1 && p.day === now.getDate()) return time;
  if (p.year !== now.getFullYear()) return lang === 'ja' ? `${p.year}/${p.month}/${p.day} ${time}` : `${shortMonth(p.month)} ${p.day}, ${p.year} ${time}`;
  if (lang === 'ja') return `${p.month}/${p.day} ${time}`;
  return `${shortMonth(p.month)} ${p.day} ${time}`;
}

/** A local time as a person reads it: the clock alone for today (`9:00`), else with the date (`11/27 9:00`, `Nov 27 9:00`), and the year when it is not this year. A text that is not a local time is returned as it is. */
export function whenText(local: string, now: Date, lang: Lang | string): string {
  const p = parseLocal(local);
  return p === null ? local : whenOfParts(p, now, lang);
}

/** The date in words even for today (a `once` is read by its day): `11/30 9:00`, `Nov 30 9:00`; with the year when it is not this year (`2027/1/2 9:00`, `Jan 2, 2027 9:00`). */
function dateTimeText(local: string, lang: Lang | string, now: Date): string {
  const p = parseLocal(local);
  if (p === null) return local;
  const time = clock(p.hour, p.minute);
  const year = p.year !== now.getFullYear();
  if (lang === 'ja') return `${year ? `${p.year}/` : ''}${p.month}/${p.day} ${time}`;
  return `${shortMonth(p.month)} ${p.day}${year ? `, ${p.year}` : ''} ${time}`;
}

/** The timing of a schedule in words: `毎時:15`, `毎日9:00`, `平日9:00`, `毎週月曜9:00`, `1回だけ11/30 9:00` (en `Hourly at :15`, `Daily 9:00`, `Weekdays 9:00`, `Every Monday 9:00`, `Once, Nov 30 9:00`). */
export function timingText(s: Pick<BotSchedule, 'kind' | 'minute' | 'hour' | 'weekday' | 'once_at'>, t: T, lang: Lang | string, now: Date = new Date()): string {
  const time = clock(s.hour ?? 0, s.minute);
  switch (s.kind) {
    case 'hourly':
      return t('schedules.timing.hourly', { minute: `:${pad2(s.minute)}` });
    case 'daily':
      return t('schedules.timing.daily', { time });
    case 'weekdays':
      return t('schedules.timing.weekdays', { time });
    case 'weekly':
      return t('schedules.timing.weekly', { weekday: weekdayName(s.weekday ?? 0, t), time });
    case 'once':
      return t('schedules.timing.once', { when: s.once_at === null ? '' : dateTimeText(s.once_at, lang, now) });
  }
}

/** The first line of a prompt, cut to `max` characters with an ellipsis. */
export function promptHead(prompt: string, max = 60): string {
  const line = prompt.split('\n').find((l) => l.trim() !== '') ?? '';
  const chars = [...line.trim()];
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`;
}

/** The failure reason in words: the ones the server names are worded, `exited: …` keeps what follows, anything else (the result text) is shown as it is. */
export function failureReasonText(reason: string | null, t: T): string {
  if (reason === null || reason === '') return t('schedules.reason.unknown');
  switch (reason) {
    case 'timeout':
      return t('schedules.reason.timeout');
    case 'stopped':
      return t('schedules.reason.stopped');
    case 'cancelled':
      return t('schedules.reason.cancelled');
    case 'bot_folder_missing':
      return t('schedules.reason.bot_folder_missing');
    case 'transcript_missing':
      return t('schedules.reason.transcript_missing');
    case 'account_error':
      return t('schedules.reason.account_error');
    case 'interrupted':
      return t('schedules.reason.interrupted');
  }
  const exited = /^exited(?::\s*(.*))?$/.exec(reason);
  if (exited !== null) return exited[1] ? t('schedules.reason.exited', { detail: exited[1] }) : t('schedules.reason.exitedPlain');
  return reason;
}

/** What a run ended as, in a word or two (a failure carries its reason). `null` outcome is a run going. */
export function outcomeText(run: Pick<ScheduleRun, 'outcome' | 'reason'>, t: T): string {
  const outcome: ScheduleOutcome | null = run.outcome;
  switch (outcome) {
    case null:
      return t('schedules.outcome.running');
    case 'ok':
      return t('schedules.outcome.ok');
    case 'no_reply':
      return t('schedules.outcome.no_reply');
    case 'failed':
      // Stopped by the owner is not a failure.
      if (run.reason === 'stopped') return t('schedules.outcome.stopped');
      return t('schedules.outcome.failed', { reason: failureReasonText(run.reason, t) });
    case 'denied':
      return t('schedules.outcome.denied');
    case 'skipped_busy':
      return t('schedules.outcome.skipped_busy');
    case 'skipped_missed':
      return t('schedules.outcome.skipped_missed');
  }
}

/** The form's fields as the screen holds them (strings, as typed). */
export interface ScheduleForm {
  kind: ScheduleKind;
  /** `0` to `59`, for hourly. */
  minute: string;
  /** `HH:MM` (`<input type="time">`), for daily, weekdays and weekly. */
  time: string;
  /** `0` (Sunday) to `6`, for weekly. */
  weekday: string;
  /** `YYYY-MM-DD` (`<input type="date">`), for once; the time of day is `onceTime`. */
  onceDate: string;
  /** `HH:MM`, for once (two selects: the WebView has no picker for a time). */
  onceTime: string;
  prompt: string;
}

/** The form to add with: 9:00 every day (hourly at :00); a `once` is at the next whole hour from `now` (15:47 is 16:00 today, 23:10 is 0:00 tomorrow). */
export function emptyScheduleForm(now: Date = new Date()): ScheduleForm {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1, 0);
  const [onceDate, onceTime] = toLocalInput(next).split('T');
  return { kind: 'daily', minute: '0', time: '09:00', weekday: '1', onceDate, onceTime, prompt: '' };
}

/** `YYYY-MM-DDTHH:MM` of the form's date and time of day, `''` without a date. */
export function onceAtOf(f: Pick<ScheduleForm, 'onceDate' | 'onceTime'>): string {
  return f.onceDate === '' ? '' : `${f.onceDate}T${f.onceTime}`;
}

/** Today's date and the date a year on, as `<input type="date">` bounds. */
export function onceDateBounds(now: Date): { min: string; max: string } {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return { min: toLocalInput(today).slice(0, 10), max: onceBounds(now).max.slice(0, 10) };
}

/** The form that edits `s`. */
export function formOfSchedule(s: BotSchedule): ScheduleForm {
  return {
    kind: s.kind,
    minute: String(s.kind === 'hourly' ? s.minute : 0),
    time: s.hour === null ? '09:00' : `${pad2(s.hour)}:${pad2(s.minute)}`,
    weekday: String(s.weekday ?? 1),
    ...(s.once_at !== null ? { onceDate: s.once_at.slice(0, 10), onceTime: s.once_at.slice(11, 16) } : { onceDate: emptyScheduleForm().onceDate, onceTime: emptyScheduleForm().onceTime }),
    prompt: s.prompt,
  };
}

const toLocalInput = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

/** The window of a `once` (docs/design.md §77): from the next whole minute to the same time a year later, as `datetime-local` values. */
export function onceBounds(now: Date): { min: string; max: string } {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes() + 1);
  const end = new Date(start.getFullYear() + 1, start.getMonth(), start.getDate(), start.getHours(), start.getMinutes());
  return { min: toLocalInput(start), max: toLocalInput(end) };
}

/** The line for what is wrong with the timing, `null` when it is fine. `keepOnceAt`: the time the schedule being edited already has; leaving it as it is is not checked again (a past one that is off may be saved with another prompt). */
function timingProblem(f: ScheduleForm, t: T, now: Date, keepOnceAt: string | null): string | null {
  switch (f.kind) {
    case 'hourly': {
      const n = Number(f.minute);
      return f.minute.trim() === '' || !Number.isInteger(n) || n < 0 || n > 59 ? t('schedules.error.minute') : null;
    }
    case 'once': {
      const onceAt = onceAtOf(f);
      if (parseLocal(onceAt) === null) return t('schedules.error.onceAt');
      if (onceAt === keepOnceAt) return null;
      const { min, max } = onceBounds(now);
      // `YYYY-MM-DDTHH:MM` sorts as time does.
      const at = onceAt.slice(0, 16);
      if (at < min) return t('schedules.error.oncePast');
      return at > max ? t('schedules.error.onceFar') : null;
    }
    default:
      return /^\d\d:\d\d$/.test(f.time) ? null : t('schedules.error.time');
  }
}

/** The line for a prompt that cannot be sent, `null` when it can (1 to 1000 characters, as a bot's Purpose). */
export function schedulePromptProblem(prompt: string, t: T): string | null {
  const n = botPurposeLength(prompt);
  if (n === 0) return t('schedules.error.promptRequired');
  return n > SCHEDULE_PROMPT_MAX ? t('schedules.error.promptTooLong', { max: SCHEDULE_PROMPT_MAX, count: n }) : null;
}

/** The body for the server, or the line for what is wrong (nothing is sent then). A `once` sends `once_at` and no `hour` / `weekday`. */
export function scheduleBodyOf(f: ScheduleForm, t: T, now: Date = new Date(), keepOnceAt: string | null = null): { body: ScheduleBody } | { problem: string; field: 'timing' | 'prompt' } {
  const timing = timingProblem(f, t, now, keepOnceAt);
  if (timing !== null) return { problem: timing, field: 'timing' };
  const prompt = schedulePromptProblem(f.prompt, t);
  if (prompt !== null) return { problem: prompt, field: 'prompt' };
  const text = f.prompt.trim();
  switch (f.kind) {
    case 'hourly':
      return { body: { kind: 'hourly', minute: Number(f.minute), prompt: text } };
    case 'once':
      return { body: { kind: 'once', once_at: onceAtOf(f), prompt: text } };
    default: {
      const [hour, minute] = f.time.split(':').map(Number);
      return {
        body: { kind: f.kind, hour, minute, ...(f.kind === 'weekly' ? { weekday: Number(f.weekday) } : {}), prompt: text },
      };
    }
  }
}

/** The line for a refused schedule request: the server's 400 message as it is, the 409s and 404 worded. */
export function scheduleErrorText(err: unknown, t: T): string {
  if (err instanceof ApiError) {
    if (err.status === 400 && err.code === 'invalid_schedule') return t('schedules.error.invalid', { message: err.message });
    if (err.status === 409 && err.code === 'too_many_schedules') return t('schedules.error.tooMany', { max: SCHEDULES_MAX });
    if (err.status === 404 && err.code === 'no_such_schedule') return t('schedules.error.gone');
  }
  return t('schedules.error.failed', { message: err instanceof Error ? err.message : '' });
}

/** The line for Run now being refused: 409 `bot_busy` (the chat is answering, waits for a permission, rewinds, or is open in another Claude) and `schedule_running`. */
export function runNowErrorText(err: unknown, t: T): string {
  if (err instanceof ApiError && err.status === 409 && err.code === 'bot_busy') return t('schedules.run.busy');
  if (err instanceof ApiError && err.status === 409 && err.code === 'schedule_running') return t('schedules.run.running');
  return t('schedules.run.failed', { message: err instanceof Error ? err.message : '' });
}

export function isScheduleGone(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && err.code === 'no_such_schedule';
}

export { botPurposeLength as schedulePromptLength };
