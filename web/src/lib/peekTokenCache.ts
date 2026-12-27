// The highlighted lines of the peek card bodies drawn recently (docs/design.md §10), so a card that shows
// one again is colored from its first render.

import type { ShikiLine } from './diffText';

export const PEEK_TOKEN_CACHE_SIZE = 16;
/** A body with more lines than this (both sides together) is not kept; the card holds its own. */
export const PEEK_TOKEN_CACHE_MAX_LINES = 2000;

/** Token lines of both sides, in the order of the text that was tokenized (not by line number: the same
 * text can sit on other lines). */
export interface PeekTokenLines {
  left: ShikiLine[];
  right: ShikiLine[];
}

// Least recently used first.
const cache = new Map<string, PeekTokenLines>();

export function getPeekTokenLines(key: string): PeekTokenLines | undefined {
  const value = cache.get(key);
  if (value) putPeekTokenLines(key, value);
  return value;
}

export function putPeekTokenLines(key: string, value: PeekTokenLines): void {
  if (value.left.length + value.right.length > PEEK_TOKEN_CACHE_MAX_LINES) return;
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > PEEK_TOKEN_CACHE_SIZE) cache.delete(cache.keys().next().value!);
}
