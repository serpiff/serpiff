// Pure logic for the Suggestions feature (Issue #347, docs/design.md §24):
// which suggestions still line up with the session ("current"), how they are
// grouped for the sidebar panel, where they land on a diff, and how each
// failure reads. Framework-free so it is cheap to unit test; the components
// (`SuggestionsPanel`, `SuggestionCard`, `RunSuggestionsDialog`) only render
// what these return.

import { ApiError } from '../api/client';
import type {
  AcceptAllResponse,
  DiffRow,
  DiffSide,
  FileEntry,
  SessionRecord,
  Suggestion,
  SuggestionModel,
  SuggestionPreset,
  SuggestionRun,
} from '../api/types';
import type { Lang, T } from '../i18n';
import type { Key } from '../i18n/en';
import type { ToastTone } from './toasts';
import { lineRowIndex } from './comments';

/** The one test behind "current" (docs/design.md §24 "実行の単位と head"):
 * a suggestion was made against exactly the session's head AND merge-base
 * (a `left` line number refers to the merge-base, so a base that moved
 * shifts it just as a new head shifts a `right` one). Accept, Accept all,
 * the unprocessed count and the placement on the diff all use this. */
export function isSuggestionCurrent(
  s: Pick<Suggestion, 'head_sha' | 'merge_base_sha'>,
  session: Pick<SessionRecord, 'head_sha' | 'merge_base_sha'>,
): boolean {
  return s.head_sha === session.head_sha && s.merge_base_sha === session.merge_base_sha;
}

export interface PartitionedSuggestions {
  /** open and current: placed on the diff, listed per file, Acceptable. */
  current: Suggestion[];
  /** open but made against another head / merge-base: listed "at <sha7>". */
  stale: Suggestion[];
  /** denied (current or not): the collapsed "Denied (N)" list. */
  denied: Suggestion[];
  /** accepted ones are pending threads now and are not listed at all. */
  accepted: Suggestion[];
}

/** Splits `suggestions` (as the server sends them: every run, every state)
 * by what the panel does with each. Order within a group is preserved. */
export function partitionSuggestions(
  suggestions: readonly Suggestion[],
  session: Pick<SessionRecord, 'head_sha' | 'merge_base_sha'>,
): PartitionedSuggestions {
  const out: PartitionedSuggestions = { current: [], stale: [], denied: [], accepted: [] };
  for (const s of suggestions) {
    if (s.state === 'accepted') out.accepted.push(s);
    else if (s.state === 'denied') out.denied.push(s);
    else if (isSuggestionCurrent(s, session)) out.current.push(s);
    else out.stale.push(s);
  }
  return out;
}

/** The unprocessed count shown in the panel header and in "Accept all (N)":
 * open and current. */
export function unprocessedCount(
  suggestions: readonly Suggestion[],
  session: Pick<SessionRecord, 'head_sha' | 'merge_base_sha'>,
): number {
  return partitionSuggestions(suggestions, session).current.length;
}

/** `suggestions` grouped by path, keeping the order of first appearance
 * (the server sorts by run, then path and line). */
export function groupByPath(suggestions: readonly Suggestion[]): { path: string; items: Suggestion[] }[] {
  const groups = new Map<string, Suggestion[]>();
  for (const s of suggestions) {
    const list = groups.get(s.path);
    if (list) list.push(s);
    else groups.set(s.path, [s]);
  }
  return [...groups].map(([path, items]) => ({ path, items }));
}

/** The panel row's position label: `R42` / `L17` (the end line for a range). */
export function suggestionLineLabel(s: Pick<Suggestion, 'side' | 'line'>): string {
  return `${s.side === 'left' ? 'L' : 'R'}${s.line}`;
}

/** The first line of a body as plain text, for the panel row (the body is
 * Markdown; only a light strip of the common markers, no rendering). */
export function suggestionPreview(body: string): string {
  const first = body.split('\n').find((l) => l.trim().length > 0) ?? '';
  return first
    .trim()
    .replace(/^(#{1,6}\s+|>\s*|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/, '')
    .replace(/[*_`]/g, '');
}

/** A commit's short form (the first 7 hex digits). */
export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

// -- placement on a diff -------------------------------------------------------

/** Whether a suggestion belongs on the diff: open and current. The one
 * predicate behind the cards (`placeableSuggestions`) and search's
 * pinned-rows reproduction (`lib/useSearch.ts`). */
export function isPlaceableSuggestion(
  s: Pick<Suggestion, 'state' | 'head_sha' | 'merge_base_sha'>,
  session: Pick<SessionRecord, 'head_sha' | 'merge_base_sha'>,
): boolean {
  return s.state === 'open' && isSuggestionCurrent(s, session);
}

/** The suggestions of `path` that belong on the diff. */
export function placeableSuggestions(
  suggestions: readonly Suggestion[],
  session: Pick<SessionRecord, 'head_sha' | 'merge_base_sha'>,
  path: string,
): Suggestion[] {
  return suggestions.filter((s) => s.path === path && isPlaceableSuggestion(s, session));
}

/**
 * Row index -> the suggestions anchored there, in the order given — the
 * suggestion counterpart of `lib/comments.ts`'s `placeThreads` (same
 * resolution, `lineRowIndex`, of a `(side, line)` to a diff row). A
 * suggestion whose line isn't in `rows` (defensive: the server only keeps
 * lines that were commentable in the diff it read) is left out; it stays in
 * the panel's list, never in a file's tail.
 */
export function placeSuggestions(suggestions: readonly Suggestion[], rows: readonly DiffRow[]): Map<number, Suggestion[]> {
  const byRow = new Map<number, Suggestion[]>();
  for (const s of suggestions) {
    const rowIndex = lineRowIndex(rows, s.side, s.line);
    if (rowIndex === null) continue;
    const existing = byRow.get(rowIndex);
    if (existing) existing.push(s);
    else byRow.set(rowIndex, [s]);
  }
  return byRow;
}

/** What `SplitDiff` draws: the placed map, or nothing while comments are
 * hidden (`c` — the rows stay pinned, only the cards go). */
export function visibleSuggestionsByRow(
  placed: Map<number, Suggestion[]>,
  hideComments: boolean,
  empty: Map<number, Suggestion[]>,
): Map<number, Suggestion[]> {
  return hideComments ? empty : placed;
}

/** One side's suggestions of a row's list. */
export function suggestionsOnSide(list: readonly Suggestion[], side: DiffSide): Suggestion[] {
  return list.filter((s) => s.side === side);
}

// -- error text -------------------------------------------------------------

export type SuggestionAction =
  | 'start the run'
  | 'cancel the run'
  | 'accept the suggestion'
  | 'accept the suggestions'
  | 'deny the suggestion'
  | 'deny all'
  | 'delete the suggestion'
  | 'delete all'
  | 'restore the suggestion';

const SUGGESTION_FAIL_KEY = {
  'start the run': 'diff.suggestion.fail.startRun',
  'cancel the run': 'diff.suggestion.fail.cancelRun',
  'accept the suggestion': 'diff.suggestion.fail.accept',
  'accept the suggestions': 'diff.suggestion.fail.acceptAll',
  'deny the suggestion': 'diff.suggestion.fail.deny',
  'deny all': 'diff.suggestion.fail.denyAll',
  'delete the suggestion': 'diff.suggestion.fail.delete',
  'delete all': 'diff.suggestion.fail.deleteAll',
  'restore the suggestion': 'diff.suggestion.fail.restore',
} as const satisfies Record<SuggestionAction, Key>;

/**
 * How a failed Suggestions request reads, by the error's `code`
 * (docs/design.md §24 "画面"; `null` = not an error: the caller just
 * re-reads). `action` completes the fallback "Failed to <action>: <message>".
 */
export function suggestionErrorMessage(action: SuggestionAction, err: unknown, t: T): string | null {
  const message = err instanceof Error ? err.message : t('common.requestFailed');
  if (err instanceof ApiError) {
    return suggestionCodeMessage(err.code ?? null, err.status, message, action, t);
  }
  return t(SUGGESTION_FAIL_KEY[action], { message });
}

/** {@link suggestionErrorMessage} for a `code` already in hand (a `failed`
 * item of Accept all carries `code` and `error` without an `ApiError`). */
export function suggestionCodeMessage(
  code: string | null,
  status: number | null,
  message: string,
  action: SuggestionAction,
  t: T,
): string | null {
  switch (code) {
    case 'already_accepted':
    case 'already_finished':
      return null;
    case 'stale_head':
      return t('diff.suggestion.staleHead');
    case 'github_head_mismatch':
      return t('diff.suggestion.headMismatch');
    case 'accept_in_progress':
      return t('diff.suggestion.acceptInProgress');
    case 'github_rejected':
      return t('common.githubRefusedComment', { message });
    case 'not_open':
      return t('diff.suggestion.notOpen');
  }
  if (status === 422) return t('common.githubRefusedComment', { message });
  if (action === 'start the run' && status === 409) return t('diff.suggestion.runInProgress');
  return t(SUGGESTION_FAIL_KEY[action], { message });
}

/** The toast for a finished Deny all. */
export function denyAllToast(denied: number, t: T): { text: string; tone: ToastTone } {
  if (denied === 0) {
    return { text: t('sidebar.suggestions.denyAllNone'), tone: 'info' };
  }
  return { text: t('sidebar.suggestions.denyAllDone', { n: denied }), tone: 'info' };
}

/** The toast for a finished Delete all. */
export function deleteAllToast(deleted: number, t: T): { text: string; tone: ToastTone } {
  if (deleted === 0) {
    return { text: t('sidebar.suggestions.deleteAllNone'), tone: 'info' };
  }
  return { text: t('sidebar.suggestions.deleteAllDone', { n: deleted }), tone: 'info' };
}

/** The toast for a finished Accept all: counts, and — when something failed
 * — the first failure's reason. */
export function acceptAllToast(result: AcceptAllResponse, t: T): { text: string; tone: ToastTone } {
  const ok = result.accepted.length;
  const failed = result.failed.length;
  if (failed === 0) {
    return { text: t('sidebar.suggestions.acceptAllDone', { n: ok }), tone: 'info' };
  }
  const first = result.failed[0]!;
  const reason =
    suggestionCodeMessage(first.code, null, first.error, 'accept the suggestions', t) ?? t('diff.suggestion.alreadyAccepted');
  return { text: t('sidebar.suggestions.acceptAllPartial', { ok, failed, reason }), tone: 'danger' };
}

// -- run information --------------------------------------------------------

/** The dictionary key of each preset's name in the run dialog's select. */
export const PRESET_LABEL_KEY: Record<SuggestionPreset, Key> = {
  review_en: 'sidebar.suggestions.preset.reviewEn',
  review_ja: 'sidebar.suggestions.preset.reviewJa',
  custom: 'sidebar.suggestions.preset.custom',
};

/** The preset the run dialog starts on when nothing valid is stored (docs/design.md §24 "既定のプリセット"):
 * the Japanese review for a Japanese UI, the English one otherwise. */
export function defaultPreset(lang: Lang): SuggestionPreset {
  return lang === 'ja' ? 'review_ja' : 'review_en';
}

export const MODEL_LABEL: Record<SuggestionModel, string> = { opus: 'Opus', sonnet: 'Sonnet' };

/** `HH:MM` in the local time zone, or `''` for an unparsable timestamp. */
export function formatRunTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Whole seconds between two ISO timestamps as `42s` / `1m 05s` (ja: 42秒 / 1分05秒), or `null`
 * when either is missing or unparsable. */
export function formatDuration(startIso: string, endIso: string | null, t: T): string | null {
  if (endIso === null) return null;
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return t('time.seconds', { n: secs });
  return t('time.minutesSeconds', { m: Math.floor(secs / 60), s: String(secs % 60).padStart(2, '0') });
}

/** Seconds elapsed since `startIso` at `nowMs`, or `null` if unparsable. */
export function elapsedSeconds(startIso: string, nowMs: number): number | null {
  const start = new Date(startIso).getTime();
  if (!Number.isFinite(start)) return null;
  return Math.max(0, Math.floor((nowMs - start) / 1000));
}

/** The pieces of the last run's info line, in order — `null`s left out. */
export function runInfoParts(run: SuggestionRun, acceptedCount: number, t: T): string[] {
  const parts: string[] = [];
  const time = formatRunTime(run.started_at);
  if (time) parts.push(time);
  parts.push(MODEL_LABEL[run.model]);
  const dur = formatDuration(run.started_at, run.finished_at, t);
  if (dur) parts.push(dur);
  if (acceptedCount > 0) parts.push(t('sidebar.suggestions.acceptedCount', { n: acceptedCount }));
  return parts;
}

/** The models a run (and a question) can use, in the order the pickers list them. */
export const MODEL_CHOICES: SuggestionModel[] = ['opus', 'sonnet'];

// -- the run dialog -----------------------------------------------------------

/** The server's cap on `custom_prompt`, in bytes after trimming
 * (`routes::suggestions::MAX_CUSTOM_PROMPT_BYTES`). */
export const CUSTOM_PROMPT_MAX_BYTES = 8 * 1024;

/** UTF-8 byte length of the trimmed custom prompt. */
export function customPromptBytes(text: string): number {
  return new TextEncoder().encode(text.trim()).length;
}

/** Why the dialog's Run is disabled, or `null` when it can run. */
export function runDisabledReason(preset: SuggestionPreset, customPrompt: string, t: T): string | null {
  if (preset !== 'custom') return null;
  if (customPrompt.trim().length === 0) return t('sidebar.suggestions.run.promptEmpty');
  if (customPromptBytes(customPrompt) > CUSTOM_PROMPT_MAX_BYTES) {
    return t('sidebar.suggestions.run.promptTooLong', { n: CUSTOM_PROMPT_MAX_BYTES / 1024 });
  }
  return null;
}

/**
 * How many files a run would send at most (the dialog's "up to N files"):
 * the web's file list minus what the server leaves out.
 * - Always: binary and image files (SVG included), `too_large` files, and
 *   files with no changed line (a pure rename; a binary file reads as 0/0
 *   too).
 * - Only with `skipUnreviewed` (Issue #821, §40): generated files (§23) and
 *   files that match the Viewed patterns.
 *
 * The server may still send fewer (input cap, control characters in a path).
 */
export function countSendableFiles(
  files: readonly Pick<FileEntry, 'generated' | 'viewed_pattern' | 'too_large' | 'added' | 'removed' | 'image'>[],
  skipUnreviewed: boolean,
): number {
  return files.filter(
    (f) =>
      !(skipUnreviewed && (f.generated || f.viewed_pattern)) &&
      !f.too_large &&
      !f.image &&
      f.added + f.removed > 0,
  ).length;
}

/** The dialog's stored choice (`localStorage`). */
export interface RunPreferences {
  preset: SuggestionPreset;
  model: SuggestionModel;
  customPrompt: string;
  /** Leave out generated and Viewed-pattern files (Issue #821). */
  skipUnreviewed: boolean;
}

/** The defaults of every field; `preset` is replaced by `defaultPreset(lang)` in `loadRunPreferences` (docs/design.md §24 "既定のプリセット"). */
export const DEFAULT_RUN_PREFERENCES: RunPreferences = {
  preset: 'review_en',
  model: 'opus',
  customPrompt: '',
  skipUnreviewed: true,
};

export function isSuggestionPreset(v: unknown): v is SuggestionPreset {
  return v === 'review_en' || v === 'review_ja' || v === 'custom';
}

export function isSuggestionModel(v: unknown): v is SuggestionModel {
  return v === 'opus' || v === 'sonnet';
}
