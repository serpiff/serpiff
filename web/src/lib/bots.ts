// What the Bots section's dialogs and requests say (docs/design.md §76): the limits of the input, the wording of the server's
// refusals and of what it tells besides (`notes`). Pure, so the dialogs and their tests share it.

import { ApiError } from '../api/client';
import type { BotFolderKept, BotRecord } from '../api/types';
import type { T } from '../i18n';

/** `name` is 1 to 64 characters, `purpose` 1 to 1000 (a line break counts one), counted in characters after the white space at both ends is cut and, for a purpose, `normalizePurpose` (the server counts the same way). */
export const BOT_NAME_MAX = 64;
export const BOT_PURPOSE_MAX = 1000;
/** The character count shows from here (8 tenths of the limit). */
export const BOT_PURPOSE_COUNT_FROM = 800;

/** Characters, as the server counts them (code points, not UTF-16 units). */
function length(text: string): number {
  return [...text].length;
}

/** The line for a name that cannot be sent, `null` when it can. */
export function botNameProblem(name: string, t: T): string | null {
  const n = length(name.trim());
  if (n === 0) return t('bots.error.nameRequired');
  return n > BOT_NAME_MAX ? t('bots.error.nameTooLong', { max: BOT_NAME_MAX }) : null;
}

/**
 * A purpose as the server stores it (`validate_purpose` in `crates/core/src/bot.rs`): `\r\n` and a lone `\r` are `\n`, the ends are cut, and the lines that
 * are empty or only white space are dropped, so a line break is a single `\n`.
 */
export function normalizePurpose(purpose: string): string {
  return purpose
    .replace(/\r\n?/g, '\n')
    .trim()
    .split('\n')
    .filter((line) => line.trim() !== '')
    .join('\n');
}

/** How many characters the server counts in a purpose (a line break is one). */
export function botPurposeLength(purpose: string): number {
  return length(normalizePurpose(purpose));
}

/** The same for a purpose. */
export function botPurposeProblem(purpose: string, t: T): string | null {
  const n = botPurposeLength(purpose);
  if (n === 0) return t('bots.error.purposeRequired');
  return n > BOT_PURPOSE_MAX ? t('bots.error.purposeTooLong', { max: BOT_PURPOSE_MAX, count: n }) : null;
}

/** The field a refusal is about, and its line: 409 `name_taken` and `path_exists` are about the name; a 400 `invalid_bot` says in its message which one
 * (`the name …` / `the purpose …`; one about the icon or the color is about neither); the rest (a failure) is about neither (`field: null`). */
export function botErrorFor(err: unknown, t: T): { field: 'name' | 'purpose' | null; text: string } {
  if (err instanceof ApiError) {
    if (err.status === 409 && err.code === 'name_taken') return { field: 'name', text: t('bots.error.nameTaken') };
    if (err.status === 409 && err.code === 'path_exists') return { field: 'name', text: t('bots.error.pathExists') };
    if (err.status === 400 && err.code === 'invalid_bot') {
      const field = /purpose/i.test(err.message) ? 'purpose' : /^the (icon|color)\b/i.test(err.message) ? null : 'name';
      return { field, text: t('bots.error.invalid', { message: err.message }) };
    }
  }
  return { field: null, text: t('bots.error.failed', { message: err instanceof Error ? err.message : '' }) };
}

/** The line for a refused or failed create / edit. */
export function botErrorText(err: unknown, t: T): string {
  return botErrorFor(err, t).text;
}

/** 404 `no_such_bot`: the bot is gone already (deleted in another window), so what was asked of it is moot and the list is read again. */
export function isBotGone(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && err.code === 'no_such_bot';
}

/** The line for `open-folder` failing: 409 `bot_folder_missing` and 500 `open_failed` are worded here, the rest by the server's message. */
export function openFolderErrorText(err: unknown, t: T): string {
  if (err instanceof ApiError && err.code === 'bot_folder_missing') return t('bots.openFolder.missing');
  const message = err instanceof Error ? err.message : '';
  if (err instanceof ApiError && err.code === 'open_failed') return t('bots.openFolder.openFailed', { message });
  return t('bots.openFolder.failed', { message });
}

/** The toast for a deletion that asked for the folder to go: a folder that was not there is no contradiction ("deleted, it was not there");
 * one that was kept says why (the bot is deleted all the same). `null` when nothing is to be said. */
export function folderKeptText(t: T, name: string, notes: readonly BotFolderKept[]): string | null {
  if (notes.length === 0) return null;
  if (notes.includes('missing')) return t('bots.delete.missingToast', { name });
  const reason = notes
    .filter((n): n is Exclude<BotFolderKept, 'missing'> => n !== 'missing')
    .map((n) => t(`bots.delete.kept.${n}`))
    .join(' ');
  return t('bots.delete.keptToast', { name, reason });
}

/** Whether a bot is among the list's, by id (`undefined`: the list is not read yet). */
export function botById(bots: readonly BotRecord[] | undefined, id: number | null): BotRecord | undefined {
  return id === null ? undefined : bots?.find((b) => b.id === id);
}
