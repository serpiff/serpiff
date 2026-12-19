// Main-thread side of syntax highlighting: a thin wrapper (`streamTokens`,
// and its `Promise` form `tokenizeLines`) around a single, lazily-created
// Web Worker (`highlight.worker.ts`) that owns the actual (expensive)
// Shiki highlighter. This file must not import `shiki` itself — see
// `highlight.worker.ts`'s module doc comment for why the highlighter setup
// (and the reasoning for `shiki/core` + the JS regex engine + explicit
// per-language imports) lives there now instead of here.

import type { HighlightCancel, HighlightMessage, HighlightRequest, HighlightResponse, HighlightTheme } from './highlightProtocol';
import type { ShikiLine } from './diffText';

export type Theme = HighlightTheme;

let worker: Worker | null = null;
/** Latched `true` the first time the worker fails in a way that means it
 * can never be used again (its script failed to load/evaluate, or a
 * message it sent couldn't be deserialized) — `streamTokens` reports
 * failure from then on rather than repeatedly constructing a new `Worker`
 * that would just fail again the same way (e.g. a CSP or `file://` restriction
 * blocking Workers entirely isn't going to change mid-session). */
let workerFailed = false;
let nextId = 0;

interface Subscriber {
  onChunk: (start: number, tokens: ShikiLine[], done: boolean) => void;
  onFail: () => void;
}
const pending = new Map<number, Subscriber>();

/** Fails (never throws — every caller already treats "couldn't highlight"
 * as "render plain text", not as an error to propagate) every still-pending
 * stream, terminates the worker (it's not coming back from this), and
 * latches `workerFailed` so no new one is created. Used for both a
 * worker-level failure (its script failed to load/evaluate, `onerror`) and
 * a message that failed to deserialize (`onmessageerror`). */
function failAllPending() {
  workerFailed = true;
  const subscribers = [...pending.values()];
  pending.clear();
  worker?.terminate();
  worker = null;
  for (const sub of subscribers) sub.onFail();
}

/** Returns the shared worker, creating it (and wiring its message/error
 * handlers) on first call. Every caller posts to the same worker instance,
 * so the highlighter it owns is built at most once. */
function getWorker(): Worker {
  if (worker) return worker;

  const w = new Worker(new URL('./highlight.worker.ts', import.meta.url), { type: 'module' });
  w.onmessage = (event: MessageEvent<HighlightResponse>) => {
    const data = event.data;
    const sub = pending.get(data.id);
    if (!sub) return; // cancelled, already settled, or for a request this instance never made
    if ('error' in data) {
      pending.delete(data.id);
      sub.onFail();
      return;
    }
    if (data.done) pending.delete(data.id);
    sub.onChunk(data.start, data.tokens, data.done);
  };
  w.onerror = () => failAllPending();
  w.onmessageerror = () => failAllPending();
  worker = w;
  return w;
}

/** Starts tokenizing `text` as `lang` for exactly one theme (not both — the
 * caller only ever needs whichever theme is currently active; re-tokenizing
 * on a theme change is the caller's job, e.g. `SplitDiff`'s
 * `useDiffTokens`) and delivers the lines as the worker finishes them
 * (§2 "ハイライト"): `onChunk(start, tokens, done)` where `tokens[0]` is line
 * `start` (0-based), chunks arrive in order and cover every line exactly
 * once, and `done` is true on the last one.
 *
 * Failure — `lang` is `null`/unrecognized, `text` is empty, the worker has
 * permanently failed, or tokenization fails for any other reason (e.g. a
 * grammar error on this content) — is reported by `onFail` instead (at most
 * once, possibly after some chunks; render plain text). It is never thrown.
 * Exactly one of "`onChunk` with `done`" and `onFail` ends a stream.
 *
 * Returns a cancel function: once called (and for a stream that already
 * ended, it's a no-op) no further callback runs, and the worker is told to
 * drop the job before its next chunk. Callbacks never run synchronously
 * inside this call. */
export function streamTokens(
  text: string,
  lang: string | null,
  theme: Theme,
  onChunk: (start: number, tokens: ShikiLine[], done: boolean) => void,
  onFail: () => void,
): () => void {
  if (lang === null || text.length === 0 || workerFailed) {
    return failLater(onFail);
  }
  const id = nextId++;
  pending.set(id, { onChunk, onFail });
  try {
    const request: HighlightRequest = { type: 'highlight', id, text, lang, theme };
    getWorker().postMessage(request satisfies HighlightMessage);
  } catch {
    // `new Worker(...)` (inside `getWorker`) or `postMessage` itself can
    // throw synchronously — e.g. a CSP violation, or the `file://`
    // restriction on module workers in some browsers — rather than
    // failing asynchronously via `onerror`. Report it like any other
    // failure instead of throwing, and don't leave the `pending` entry set
    // above stuck forever.
    pending.delete(id);
    return failLater(onFail);
  }
  return () => {
    if (!pending.delete(id)) return;
    try {
      const cancel: HighlightCancel = { type: 'cancel', id };
      worker?.postMessage(cancel satisfies HighlightMessage);
    } catch {
      // The worker is going away anyway; nothing is waiting on this id.
    }
  };
}

/** Reports failure from a microtask (so callers never see a callback run
 * before `streamTokens` returns), unless cancelled first. */
function failLater(onFail: () => void): () => void {
  let cancelled = false;
  queueMicrotask(() => {
    if (!cancelled) onFail();
  });
  return () => {
    cancelled = true;
  };
}

/** Tokenizes `text` as `lang` and resolves with all lines once the worker
 * is done (`streamTokens` collected). Resolves `null` (render plain text)
 * on any failure — callers never need to distinguish the cases, so this
 * never rejects.
 *
 * With `signal`, aborting cancels the worker job (nothing is started if it's
 * already aborted) and the promise then NEVER settles: every caller aborts
 * only because it is discarding the result, and resolving `null` instead
 * would look like a real "no highlighting" outcome to a caller that caches
 * or continues a loop after its `await`. An unsettled promise with no other
 * references is simply garbage collected. */
export function tokenizeLines(
  text: string,
  lang: string | null,
  theme: Theme,
  signal?: AbortSignal,
): Promise<ShikiLine[] | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) return;
    const lines: ShikiLine[] = [];
    const cancel = streamTokens(
      text,
      lang,
      theme,
      (_start, tokens, done) => {
        for (const line of tokens) lines.push(line);
        if (done) resolve(lines);
      },
      () => resolve(null),
    );
    signal?.addEventListener('abort', cancel, { once: true });
  });
}
