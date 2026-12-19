// What a form keeps in its state for an error line (docs/design.md §44 "訳さないもの"): either a text that
// is not ours to translate (a server or library message, or a raw string from the folder chooser), or a
// dictionary key with its params. The sentence is worded when it is drawn, so a language change reaches
// an error that is already showing.
//
// Not `failureText.ts`: that one builds a sentence (our prefix around an error's message) at draw time
// from a message the component keeps; an `ErrorMark` is the container the state itself holds, for an
// error line that may be a bare server message, a sentence of ours, or a sentence with params.

import type { Params, T } from '../i18n';
import type { Key } from '../i18n/en';

export type ErrorMark = { raw: string } | { key: Key; params?: Params };

/** The error line's text. */
export function errorMarkText(t: T, mark: ErrorMark): string {
  return 'raw' in mark ? mark.raw : t(mark.key, mark.params);
}

/** An `Error`'s own message as is; the dictionary's `fallbackKey` for anything else. */
export function errorOrKey(err: unknown, fallbackKey: Key): ErrorMark {
  return err instanceof Error ? { raw: err.message } : { key: fallbackKey };
}

/** `key` (the sentence with `{message}`) around an `Error`'s message, or `plainKey` (`…Plain`) when
 * `err` is not an `Error` (`failureText.ts`'s pairing of keys, as a mark). */
export function failureMark(err: unknown, key: Key, plainKey: Key): ErrorMark {
  return err instanceof Error ? { key, params: { message: err.message } } : { key: plainKey };
}
