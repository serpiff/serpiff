// Pure helpers for the sidebar's Checks panel (Issue #427, docs/design.md §29 "区画"): the
// header's counts, the row's mark / name / link / time, the refetch interval and the error
// text. No React or DOM (only `ApiError` from the client, to read an error's status), so each is
// unit-tested on its own (`checks.test.ts`).

import { ApiError } from '../api/client';
import type { T } from '../i18n';
import type {
  CheckAnnotation,
  CheckStep,
  CheckAnnotationLevel,
  CheckCategory,
  CheckItem,
  CheckRunItem,
  ChecksState,
  ChecksInfo,
  ChecksSummary,
  DiffRow,
} from '../api/types';
import { lineRowIndex } from './comments';

/** The mark of a category's row, in the category's colour (`ChecksPanel.module.css`). The three
 * the header counts are the strong ones; cancelled / neutral / skipped are deliberately faint. */
export const CATEGORY_MARK: Record<CheckCategory, string> = {
  failing: '✕',
  pending: '●',
  success: '✓',
  cancelled: '⊘',
  neutral: '○',
  skipped: '–',
};

/** One header count: `✕ 2` etc. */
export interface ChecksHeaderCount {
  category: 'failing' | 'pending' | 'success';
  mark: string;
  count: number;
}

/** The header's right-edge counts, failing → pending → success; a 0 is left out (§29 "区画"),
 * so an empty array means "show nothing" (no CI). Cancelled / neutral / skipped are not counted. */
export function checksHeaderCounts(summary: ChecksSummary): ChecksHeaderCount[] {
  const counts: ChecksHeaderCount[] = [
    { category: 'failing', mark: CATEGORY_MARK.failing, count: summary.failing },
    { category: 'pending', mark: CATEGORY_MARK.pending, count: summary.pending },
    { category: 'success', mark: CATEGORY_MARK.success, count: summary.success },
  ];
  return counts.filter((c) => c.count > 0);
}

/** The header icon's state (Issue #787, §29 "区画"). */
export type ChecksHeaderState = ChecksState;

/** Failing beats pending beats success (the counts' order); anything else — no data, 0 items,
 * only cancelled / neutral / skipped — is `neutral`. */
export function checksHeaderState(summary: ChecksSummary | undefined): ChecksHeaderState {
  if (!summary) return 'neutral';
  if (summary.failing > 0) return 'failing';
  if (summary.pending > 0) return 'pending';
  if (summary.success > 0) return 'success';
  return 'neutral';
}

/** Whether the icon's entrance replays on this change: only a running check finishing
 * (pending → failing / success). */
export function checksStateReplays(prev: ChecksHeaderState, next: ChecksHeaderState): boolean {
  return prev === 'pending' && (next === 'failing' || next === 'success');
}

/** How a row's name is split: `workflow` (dimmed) is set only for an Actions job. */
export interface CheckDisplayName {
  workflow: string | null;
  name: string;
}

/** `workflow / name` for an Actions job (`actions` non-null and a workflow name), the check run's
 * `name` otherwise, a status's `context`. */
export function checkDisplayName(item: CheckItem): CheckDisplayName {
  if (item.type === 'status') return { workflow: null, name: item.context };
  const workflow = item.actions !== null && item.workflow ? item.workflow : null;
  return { workflow, name: item.name };
}

/** The `http(s)` URL of an item (§17 "外部リンク"): a status's `target_url` (what its row opens); a
 * check run's `details_url` (its row opens the detail dialog, which links here). `null` when there
 * is none or it is not http(s). */
export function checkLinkUrl(item: CheckItem): string | null {
  const url = item.type === 'status' ? item.target_url : item.details_url;
  if (!url) return null;
  return /^https?:\/\//i.test(url) ? url : null;
}

/** Whether a check run is running now: pending with a start time and no end. */
export function isCheckRunning(item: CheckItem): boolean {
  return item.type === 'check_run' && item.category === 'pending' && item.started_at !== null && item.completed_at === null;
}

/** Seconds as `45s`, `1m 23s`, `2h 5m` (negative clamps to 0; the seconds drop out from 1 h up),
 * worded by `time.*` (ja: 45秒 / 1分23秒 / 2時間5分). */
export function formatCheckDuration(totalSeconds: number, t: T): string {
  const secs = Math.max(0, Math.floor(totalSeconds));
  if (secs < 60) return t('time.seconds', { n: secs });
  if (secs < 3600) return t('time.minutesSeconds', { m: Math.floor(secs / 60), s: secs % 60 });
  return t('time.hoursMinutes', { h: Math.floor(secs / 3600), m: Math.floor((secs % 3600) / 60) });
}

/** A check run's time shown at the row's right: the duration `started_at`→`completed_at`, or for
 * a running one the time since `started_at` plus `…`. `null` for a status, a queued run (no
 * `started_at`) and unparsable times. */
export function checkRunTime(item: CheckItem, nowMs: number, t: T): string | null {
  if (item.type !== 'check_run' || item.started_at === null) return null;
  const start = Date.parse(item.started_at);
  if (!Number.isFinite(start)) return null;
  if (item.completed_at !== null) {
    const end = Date.parse(item.completed_at);
    return Number.isFinite(end) ? formatCheckDuration((end - start) / 1000, t) : null;
  }
  if (item.category !== 'pending') return null;
  return `${formatCheckDuration((nowMs - start) / 1000, t)}…`;
}

/** `setInterval` / react-query's timer overflows above this (2^31 - 1 ms) and fires continuously. */
export const MAX_TIMER_MS = 2_147_483_647;

/** `refetchInterval` for `useChecks` (§29 "取り直し"): `poll_interval_secs` while at least one
 * item is pending or there are no items at all (right after a push CI may not be registered yet,
 * so "No checks" would otherwise stay until the head moves again); `false` once everything is
 * settled, when the interval is 0, or while there is no data yet. Capped at the timer limit.
 * `error` is the last fetch's error (react-query keeps the old data after a failed refetch and
 * the interval keeps running): a 401 / 403 will not fix itself by waiting, so polling stops until
 * the head moves (the head reconcile); network errors, 5xx and a rate-limit 403 (`code: "rate_limited"`) keep polling. For 60 s after a
 * successful re-run (`rerunAt`, at `now`) it polls every 3 s even with nothing pending, and a
 * `poll_interval_secs` of 0 stops that too. */
export function checksRefetchInterval(
  info: ChecksInfo | undefined,
  error?: unknown,
  rerunAt: number | null = null,
  now: number = Date.now(),
): number | false {
  if (!info || !(info.poll_interval_secs > 0)) return false;
  if (isPollStopError(error)) return false;
  const waiting = info.items.length === 0 || info.items.some((i) => i.category === 'pending');
  if (waiting) return Math.min(info.poll_interval_secs * 1000, MAX_TIMER_MS);
  // Just after a re-run GitHub may not have made the new attempt's check runs yet, so a list of
  // all-completed items is not "settled": keep looking for a while (§29 "再実行").
  if (rerunAt !== null && now - rerunAt < RERUN_WATCH_MS) return RERUN_POLL_MS;
  return false;
}

/** Whether a failed poll will not fix itself by waiting: a 401, or a 403 that is not a rate limit
 * (the server's `code: "rate_limited"`, §44; GitHub's text is not read). Shared with the comment polling (`commentPolling.ts`). */
export function isPollStopError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || (error.status === 403 && error.code !== RATE_LIMITED));
}

/** How long after a successful re-run the list is polled even with nothing pending, and how often. */
export const RERUN_WATCH_MS = 60_000;
export const RERUN_POLL_MS = 3_000;

/** The `code` of a 403 that is GitHub's (secondary) rate limit ("API rate limit exceeded", "You have
 * exceeded a secondary rate limit"): not a permission problem, and it passes by waiting, so it gets
 * no permission hint and does not stop the polling. */
const RATE_LIMITED = 'rate_limited';

/** The `code` of a 403 on a re-run whose target is going now. */
const ALREADY_RUNNING = 'already_running';

/** The panel's error text: GitHub's message as it is, and the permission hint for a 403 (fine-grained
 * tokens; a `gh` token with `repo` + `workflow` is enough; `code` is the `ApiError`'s, `undefined`
 * for any other error). */
export function checksErrorText(
  message: string,
  status: number | undefined,
  code: string | undefined,
  t: T,
): { message: string; hint: string | null } {
  return { message, hint: status === 403 && code !== RATE_LIMITED ? t('sidebar.checks.forbiddenHint') : null };
}

/** The re-run's error text: GitHub's message as it is, and the permission hint for a 403 (it needs
 * Actions: write), except "already running" (the run is going now; the token is fine, so the hint would mislead). */
export function checksRerunErrorText(
  message: string,
  status: number | undefined,
  code: string | undefined,
  t: T,
): { message: string; hint: string | null } {
  const forbidden = status === 403 && code !== ALREADY_RUNNING && code !== RATE_LIMITED;
  return { message, hint: forbidden ? t('sidebar.checks.rerunForbiddenHint') : null };
}

/** Whether any check run of the workflow run `runId` (`actions.run_id`) is failing. */
export function runHasFailing(items: readonly CheckItem[], runId: number): boolean {
  return items.some((i) => i.type === 'check_run' && i.category === 'failing' && i.actions?.run_id === runId);
}

/** The check run the detail dialog shows once `runId` is gone from `items` (a re-run gives every
 * check run a new id): `runId`'s own run while the list still has it; otherwise the first check
 * run with the same display name (`workflow / name`) as `lastItem`, the one last shown; `undefined`
 * (close the dialog) when there is none or nothing was shown yet. */
export function followCheckRun(
  items: readonly CheckItem[],
  runId: number | null,
  lastItem: CheckRunItem | null,
): CheckRunItem | undefined {
  if (runId === null) return undefined;
  const runs = items.filter((i): i is CheckRunItem => i.type === 'check_run');
  const same = runs.find((i) => i.id === runId);
  if (same || !lastItem) return same;
  const want = checkDisplayName(lastItem);
  return runs.find((i) => {
    const got = checkDisplayName(i);
    return got.workflow === want.workflow && got.name === want.name;
  });
}

// -- annotations on the diff (Issue #427 stage 3, docs/design.md §29 "差分の上の annotation") ----

/** The level's mark: the card's header band, the Files row and the file header (`AnnotationMark`). */
export const ANNOTATION_MARK: Record<CheckAnnotationLevel, string> = {
  failure: '✕',
  warning: '⚠',
  notice: '●',
};

/** Heaviest first: the order within one row's cards, and which level a file's mark shows. */
export const ANNOTATION_LEVELS: readonly CheckAnnotationLevel[] = ['failure', 'warning', 'notice'];

/** The row an annotation sits under: `end_line`'s row on the RIGHT side (a multi-line one too),
 * or `null` when `rows` has no such line (§29 "差分に結びつかないもの"; a deleted / binary /
 * too-large file has no rows at all). `rows` hold the whole file, gaps being only folded in the
 * view, so "in the diff" is just "the line exists". */
export function annotationRowIndex(annotation: Pick<CheckAnnotation, 'end_line'>, rows: readonly DiffRow[]): number | null {
  return lineRowIndex(rows, 'right', annotation.end_line);
}

/** Row index -> the annotations anchored there (`annotations` are one path's, as with
 * `placeSuggestions`). Within a row the heavier level comes first (failure → warning → notice),
 * the given order breaking ties; an annotation with no row is left out. */
export function placeAnnotations(
  annotations: readonly CheckAnnotation[],
  rows: readonly DiffRow[],
): Map<number, CheckAnnotation[]> {
  const byRow = new Map<number, CheckAnnotation[]>();
  for (const a of annotations) {
    const rowIndex = annotationRowIndex(a, rows);
    if (rowIndex === null) continue;
    const existing = byRow.get(rowIndex);
    if (existing) existing.push(a);
    else byRow.set(rowIndex, [a]);
  }
  for (const list of byRow.values()) {
    if (list.length > 1) list.sort((a, b) => ANNOTATION_LEVELS.indexOf(a.level) - ANNOTATION_LEVELS.indexOf(b.level));
  }
  return byRow;
}

/** Per check run, how many annotations do not bind to the diff: the `path` is not one of the
 * diff's files (`filePaths`), or that file's rows (`rowsByPath`) lack `end_line`. A file whose rows
 * have not arrived yet counts nothing (so the number only ever appears once it is known). A
 * `truncated` response makes the numbers lower bounds; the display does not change. Runs with
 * 0 are left out. */
export function outsideCountsByRun(
  annotations: readonly CheckAnnotation[],
  filePaths: ReadonlySet<string>,
  rowsByPath: ReadonlyMap<string, readonly DiffRow[]>,
): Map<number, number> {
  const counts = new Map<number, number>();
  for (const a of annotations) {
    let outside: boolean;
    if (!filePaths.has(a.path)) outside = true;
    else {
      const rows = rowsByPath.get(a.path);
      if (!rows) continue;
      outside = annotationRowIndex(a, rows) === null;
    }
    if (outside) counts.set(a.check_run_id, (counts.get(a.check_run_id) ?? 0) + 1);
  }
  return counts;
}

/** The key of `useCheckAnnotations` after `annotations`: `id:annotations_count` of each check run
 * that has annotations, by id, joined with `,`. A re-run (new ids), annotations arriving while a
 * run is going, or a new run change it, so the cache refetches; `''` (no annotations anywhere)
 * means "do not fetch". */
export function annotationsSignature(info: ChecksInfo | undefined): string {
  if (!info) return '';
  return info.items
    .flatMap((i) => (i.type === 'check_run' && i.annotations_count > 0 ? [i] : []))
    .sort((a, b) => a.id - b.id)
    .map((i) => `${i.id}:${i.annotations_count}`)
    .join(',');
}

export type AnnotationLevelCounts = Record<CheckAnnotationLevel, number>;

export function countAnnotationLevels(annotations: readonly Pick<CheckAnnotation, 'level'>[]): AnnotationLevelCounts {
  const counts: AnnotationLevelCounts = { failure: 0, warning: 0, notice: 0 };
  for (const a of annotations) counts[a.level] += 1;
  return counts;
}

/** The heaviest level present, `null` for none. */
export function heaviestAnnotationLevel(counts: AnnotationLevelCounts): CheckAnnotationLevel | null {
  return ANNOTATION_LEVELS.find((l) => counts[l] > 0) ?? null;
}

/** `1 failures, 2 warnings` (a level with 0 is left out). */
export function annotationBreakdown(counts: AnnotationLevelCounts, t: T): string {
  return ANNOTATION_LEVELS.filter((l) => counts[l] > 0)
    .map((l) => t(`diff.annotation.${l}`, { n: counts[l] }))
    .join(t('common.listSeparator'));
}

/** The band's right side: the check's name, then ` · lines a–b` for a range and ` · col n`. */
export function annotationSourceText(
  a: Pick<CheckAnnotation, 'check_name' | 'start_line' | 'end_line' | 'start_column'>,
  t: T,
): string {
  let text = a.check_name;
  if (a.start_line !== a.end_line) text += t('diff.annotation.sourceLines', { a: a.start_line, b: a.end_line });
  if (a.start_column !== null) text += t('diff.annotation.sourceCol', { n: a.start_column });
  return text;
}

/** React keys for a row's annotation cards, built from their content; only an exact duplicate
 * gets a `#n` suffix to tell it apart. */
export function annotationKeys(list: readonly CheckAnnotation[]): string[] {
  const seen = new Map<string, number>();
  return list.map((a) => {
    // JSON, not a `|` join: a message can't then forge another's base, or a `#n`-suffixed duplicate's key.
    const base = JSON.stringify([a.check_run_id, a.start_line, a.end_line, a.start_column, a.level, a.title, a.message]);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}#${n}`;
  });
}

// -- the detail dialog (Issue #427 stage 4, docs/design.md §29 "詳細のダイアログ") ----------------

/** A step's duration `started_at`→`completed_at`; `null` while it has no end (or no start) and for
 * unparsable times. */
export function checkStepTime(step: Pick<CheckStep, 'started_at' | 'completed_at'>, t: T): string | null {
  if (step.started_at === null || step.completed_at === null) return null;
  const start = Date.parse(step.started_at);
  const end = Date.parse(step.completed_at);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return formatCheckDuration((end - start) / 1000, t);
}

/** `path:line`, or `path:start–end` for a range (head-side lines). */
export function annotationLocation(a: Pick<CheckAnnotation, 'path' | 'start_line' | 'end_line'>): string {
  return a.start_line === a.end_line ? `${a.path}:${a.start_line}` : `${a.path}:${a.start_line}–${a.end_line}`;
}

/** The log section's error text: GitHub's message as it is, and the log's permission hint for a 403
 * (it needs Actions: read, unlike the list). */
export function checkLogErrorText(
  message: string,
  status: number | undefined,
  code: string | undefined,
  t: T,
): { message: string; hint: string | null } {
  return { message, hint: status === 403 && code !== RATE_LIMITED ? t('sidebar.checks.logForbiddenHint') : null };
}
