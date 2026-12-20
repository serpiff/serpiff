// What the Chats section's dialogs and requests say (docs/design.md §104): the limit of a name, the wording of the server's refusals and of what it
// tells besides (`notes`). Pure, so the dialogs and their tests share it.

import { ApiError } from '../api/client';
import type { StandaloneChat, StandaloneKept } from '../api/types';
import type { T } from '../i18n';

/** A name is 1 to 64 characters, counted in characters (code points) after the white space at both ends is cut (the server counts the same way). */
export const STANDALONE_TITLE_MAX = 64;

/** A control character (the server's `invalid_chat` refuses it, and so does the field). */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** The line for a name that cannot be sent, `null` when it can. */
export function standaloneTitleProblem(title: string, t: T): string | null {
  const trimmed = title.trim();
  const n = [...trimmed].length;
  if (n === 0) return t('chats.error.titleRequired');
  if (n > STANDALONE_TITLE_MAX) return t('chats.error.titleTooLong', { max: STANDALONE_TITLE_MAX });
  return CONTROL.test(trimmed) ? t('chats.error.titleControl') : null;
}

/** The line for a refused or failed rename. */
export function standaloneErrorText(err: unknown, t: T): string {
  if (err instanceof ApiError && err.status === 400 && err.code === 'invalid_chat') return t('chats.error.invalid', { message: err.message });
  return t('chats.error.failed', { message: err instanceof Error ? err.message : '' });
}

/** 404 `no_such_chat`: the chat is gone already (deleted in another window), so what was asked of it is moot and the list is read again. */
export function isStandaloneGone(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && err.code === 'no_such_chat';
}

/** The line for `open-folder` failing: 409 `chat_folder_missing` and 500 `open_failed` are worded here, the rest by the server's message. */
export function standaloneOpenFolderErrorText(err: unknown, t: T): string {
  if (err instanceof ApiError && err.code === 'chat_folder_missing') return t('chats.openFolder.missing');
  const message = err instanceof Error ? err.message : '';
  if (err instanceof ApiError && err.code === 'open_failed') return t('chats.openFolder.openFailed', { message });
  return t('chats.openFolder.failed', { message });
}

/** The toast for a deletion that left something behind (the chat is deleted all the same): a folder that was not there is no contradiction
 * ("deleted, it was not there"); what was kept says why. `null` when nothing is to be said. */
export function standaloneKeptText(t: T, name: string, notes: readonly StandaloneKept[]): string | null {
  if (notes.length === 0) return null;
  const kept = notes.filter((n): n is Exclude<StandaloneKept, 'folder_missing'> => n !== 'folder_missing');
  if (kept.length === 0) return t('chats.delete.missingToast', { name });
  return t('chats.delete.keptToast', { name, reason: kept.map((n) => t(`chats.delete.kept.${n}`)).join(' ') });
}

/** A chat's name as the list shows it: the reader's, else the one made from the first message, else `New chat`. */
export function standaloneDisplayTitle(chat: Pick<StandaloneChat, 'title'>, t: T): string {
  return chat.title.trim() === '' ? t('chats.row.untitled') : chat.title;
}

/** Whether a chat is among the list's, by id (`undefined`: the list is not read yet). */
export function standaloneById(chats: readonly StandaloneChat[] | undefined, id: number | null): StandaloneChat | undefined {
  return id === null ? undefined : chats?.find((c) => c.id === id);
}
