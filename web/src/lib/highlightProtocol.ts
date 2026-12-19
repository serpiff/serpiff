// The `postMessage` wire format shared between the main thread
// (`highlighter.ts`) and `highlight.worker.ts`, plus the one pure
// transformation between them (`slimTokens`) — split out from both so it's
// framework/library-free (no DOM lib, no `self`/`postMessage` globals, no
// Shiki import) and so `slimTokens` itself is cheap to unit test without
// spinning up a real Worker or loading Shiki.

import type { ShikiLine, ShikiToken } from './diffText';

export type HighlightTheme = 'light' | 'dark';

/** Lines per chunk (§2 "ハイライト"): the worker tokenizes this many lines,
 * then yields so other requests and cancellations get a turn. 200 lines is
 * at most ~56 ms on the worst measured input (TSX), and splitting this way
 * costs nothing in total time. */
export const HIGHLIGHT_CHUNK_LINES = 200;

/** Finished lines are posted to the main thread at most this often (and
 * once more when the job finishes), so a long file doesn't cost one
 * `postMessage` + React update per chunk. */
export const HIGHLIGHT_FLUSH_INTERVAL_MS = 100;

/** Main thread → worker: tokenize `text`. Progress comes back as
 * `HighlightProgress` messages carrying the same `id`. */
export interface HighlightRequest {
  type: 'highlight';
  id: number;
  text: string;
  lang: string;
  theme: HighlightTheme;
}

/** Main thread → worker: the result for `id` is no longer wanted. The worker
 * drops the job before its next chunk and sends nothing more for it; an
 * unknown (already finished or never seen) `id` is ignored. */
export interface HighlightCancel {
  type: 'cancel';
  id: number;
}

export type HighlightMessage = HighlightRequest | HighlightCancel;

/** Worker → main thread: finished lines `[start, start + tokens.length)`
 * (`start` is the 0-based line number of `tokens[0]`). `done` is true on the
 * last message for `id`. */
export interface HighlightProgress {
  id: number;
  start: number;
  tokens: ShikiLine[];
  done: boolean;
}

/** Worker → main thread: the job for `id` failed (unrecognized language, a
 * tokenizer exception, ...) and is dropped; nothing more follows for it. */
export interface HighlightError {
  id: number;
  error: string;
}

/** Worker → main thread. Narrow with a single `'error' in response` check. */
export type HighlightResponse = HighlightProgress | HighlightError;

/** The subset of Shiki's `ThemedToken` (returned by `codeToTokensBase`) this
 * app ever reads — see `ShikiToken`. Typed structurally here (rather than
 * importing Shiki's own type) so this module stays Shiki-free; a real
 * `ThemedToken[][]` (which has more fields — `offset`, `explanation`, ...)
 * is assignable to it as-is. */
type RawToken = { content: string; color?: string; fontStyle?: number };

/**
 * Strips every Shiki token down to just `ShikiToken`'s three fields before
 * it crosses the worker boundary via `postMessage` — `ThemedToken` also
 * carries `offset`, `explanation`, etc. that this app never renders, and
 * that would otherwise get `structuredClone`d for nothing on every request.
 */
export function slimTokens(tokens: RawToken[][]): ShikiLine[] {
  return tokens.map(
    (line): ShikiLine =>
      line.map((t): ShikiToken => {
        const slim: ShikiToken = { content: t.content };
        if (t.color !== undefined) slim.color = t.color;
        if (t.fontStyle !== undefined) slim.fontStyle = t.fontStyle;
        return slim;
      }),
  );
}
