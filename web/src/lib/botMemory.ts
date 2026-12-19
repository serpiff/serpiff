// What the Memory dialog of a bot says and checks (docs/design.md §84): the order of the files, the words for the tidy-up's last result and the history, and the wording of the server's refusals.
// Pure, so the dialog and its tests share it.

import { ApiError } from '../api/client';
import type { BotMemoryFile, BotMemoryRemoved, BotMemoryTidy, BotMemoryVersion } from '../api/types';
import type { Lang, T } from '../i18n';
import { checkedAtText } from './botGithub';

/** The files in the order the list shows them: `SOUL.md`, `MEMORY.md`, then what is under `memory/` by path. */
export function orderedFiles(files: readonly BotMemoryFile[]): BotMemoryFile[] {
  const rank = (p: string) => (p === 'SOUL.md' ? 0 : p === 'MEMORY.md' ? 1 : 2);
  return [...files].sort((a, b) => rank(a.path) - rank(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The files under `memory/` (what can be deleted). */
export function isMemoryFolderFile(path: string): boolean {
  return path.startsWith('memory/');
}

/** The text shown for a file: `null` for a link, a large file or one that is not text (nothing to show, nothing to edit). */
export function fileText(f: BotMemoryFile): string | null {
  return f.link || f.too_large ? null : f.content;
}

/** The hash a save or a delete must name for `path` now: `""` when the file is not there. */
export function hashOf(files: readonly BotMemoryFile[], path: string): string {
  return files.find((f) => f.path === path)?.hash ?? '';
}

/** The reasons of the removed lines, counted, in the order of the dictionary. */
const REASONS = ['duplicate', 'superseded', 'stale', 'secret', 'instruction', 'other'] as const;
export type ReasonKey = (typeof REASONS)[number];

/** A reason the server sent, as one of the six (a word not known is "other"). */
export function reasonKey(reason: string): ReasonKey {
  return (REASONS as readonly string[]).includes(reason) ? (reason as ReasonKey) : 'other';
}

/** `duplicate 1, superseded 4` for the removed lines (only the reasons that happened). */
export function reasonCounts(removed: readonly BotMemoryRemoved[], t: T): string {
  const counts = new Map<ReasonKey, number>();
  for (const r of removed) counts.set(reasonKey(r.reason), (counts.get(reasonKey(r.reason)) ?? 0) + 1);
  return REASONS.filter((k) => counts.has(k))
    .map((k) => t(`memory.reason.${k}`, { n: counts.get(k)! }))
    .join(t('memory.list.sep'));
}

/** What a version says besides its kind: a tidy-up's lines before and after (with the reasons), the file of an edit or a delete. */
export function versionDetail(v: BotMemoryVersion, t: T): string {
  if (v.kind === 'tidy') {
    if (v.lines_before === null || v.lines_after === null) return '';
    const params = { before: v.lines_before, after: v.lines_after };
    return v.removed.length === 0 ? t('memory.history.tidy', params) : t('memory.history.tidyWithReasons', { ...params, list: reasonCounts(v.removed, t) });
  }
  return v.path ?? '';
}

/** The words for how the last tidy-up ended (with the reason when it failed); `null` before the first one. */
export function tidyOutcomeText(tidy: Pick<BotMemoryTidy, 'last_outcome' | 'error'>, t: T): string | null {
  switch (tidy.last_outcome) {
    case null:
      return null;
    case 'failed':
      return tidy.error === null || tidy.error === '' ? t('memory.outcome.failedPlain') : t('memory.outcome.failed', { error: tidy.error });
    case 'tidied':
    case 'no_change':
    case 'discarded':
      return t(`memory.outcome.${tidy.last_outcome}`);
    default:
      return null;
  }
}

/** The line for the tidy-up's last end: `Last: 11/28 04:02 tidied up`, or that it has not run. */
export function tidyLastText(tidy: BotMemoryTidy, now: Date, lang: Lang | string, t: T): string {
  const outcome = tidyOutcomeText(tidy, t);
  if (tidy.last_at === null || outcome === null) return t('memory.tidy.never');
  return t('memory.tidy.last', { when: checkedAtText(tidy.last_at, now, lang), outcome });
}

/** The tidy-up turned itself off after failing (the server does it at the 5th failure in a row, and marks the bot's row; it says so in `off_by_failures`). */
export function tidyOffByFailures(tidy: Pick<BotMemoryTidy, 'enabled' | 'off_by_failures'>): boolean {
  return !tidy.enabled && tidy.off_by_failures;
}

/** 409 `memory_changed`: the file is not what was shown. */
export function isMemoryChanged(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.code === 'memory_changed';
}

/** 409 `bot_folder_missing`: the bot's folder is not there. */
export function isFolderMissing(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.code === 'bot_folder_missing';
}

/** The line for a refused or failed save, delete, restore or tidy-up. */
export function memoryErrorText(err: unknown, t: T): string {
  if (err instanceof ApiError) {
    if (err.status === 413 && err.code === 'memory_too_large') return t('memory.error.tooLarge');
    if (err.status === 400 && err.code === 'invalid_memory_path') return t('memory.error.invalidPath', { message: err.message });
    if (err.status === 409 && err.code === 'bot_folder_missing') return t('memory.error.folderMissing');
    if (err.status === 409 && err.code === 'memory_tidying') return t('memory.error.tidying');
    if (err.status === 404 && err.code === 'no_such_version') return t('memory.error.noVersion');
  }
  return t('memory.error.failed', { message: err instanceof Error ? err.message : '' });
}
