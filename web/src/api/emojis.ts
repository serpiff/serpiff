// The emoji completion's dictionary (Issue #785, docs/design.md §19 「絵文字ショートコード」): fetched the
// first time an input box that completes shortcodes is opened, then kept for the life of the page (the list
// never changes while the server runs).

import { getEmojis } from './client';
import type { EmojiEntry } from './types';

let loaded: EmojiEntry[] | null = null;
let pending: Promise<EmojiEntry[]> | null = null;
// Bumped by `primeEmojis` / `resetEmojisForTest`: a response of an older request must not overwrite them.
let generation = 0;

/** The dictionary if it has already arrived. */
export function loadedEmojis(): EmojiEntry[] | null {
  return loaded;
}

/** Fetches the dictionary once; callers share the request. A failure is not kept, so the next call retries. */
export function loadEmojis(): Promise<EmojiEntry[]> {
  if (loaded) return Promise.resolve(loaded);
  if (!pending) {
    const mine = generation;
    const request: Promise<EmojiEntry[]> = getEmojis().then(
      (res) => {
        if (mine !== generation) return loaded ?? res.emojis;
        loaded = res.emojis;
        pending = null;
        return res.emojis;
      },
      (err: unknown) => {
        if (mine === generation) pending = null;
        throw err;
      },
    );
    pending = request;
  }
  return pending;
}

/** Storybook and tests: sets the dictionary without asking the server. */
export function primeEmojis(entries: EmojiEntry[]): void {
  generation++;
  loaded = entries;
  pending = null;
}

/** For tests (and Storybook's cleanup): forgets the dictionary. */
export function resetEmojisForTest(): void {
  generation++;
  loaded = null;
  pending = null;
}
