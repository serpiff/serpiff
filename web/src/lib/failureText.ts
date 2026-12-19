// The text of a failure whose cause is an error's own message (docs/design.md §44 "訳さないもの"): the message
// is a server or library text and stays as it is, and only the prefix around it is in the dictionary.

import type { T } from '../i18n';
import type { Key } from '../i18n/en';

/** An error's message, `''` when it has none (a non-`Error`): what a component keeps in its state, so the
 * sentence is worded when it is drawn, in the language of that moment. */
export function failureMessage(err: unknown): string {
  return err instanceof Error ? err.message : '';
}

/** `key` (the sentence with `{message}`) around `message`, or `plainKey` (`…Plain`) when there is none. */
export function failureText(t: T, message: string, key: Key, plainKey: Key): string {
  return message === '' ? t(plainKey) : t(key, { message });
}
