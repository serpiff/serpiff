// Web Worker counterpart of `highlighter.ts`: owns the (expensive) Shiki
// highlighter entirely off the main thread, so tokenizing a large file's
// text never blocks scrolling/typing/rendering there. `highlighter.ts` (the
// main thread) must no longer import `shiki` at all — that's why this setup
// lives here instead of there now.
//
// Built from `shiki/core` + the JS regex engine + explicit per-language
// dynamic imports (`LANG_LOADERS` in `highlightLangLoaders.ts`), rather than the top-level `shiki` package: that
// default entry statically re-exports a bundle registry covering every
// language Shiki ships (~300), so even though only the configured languages
// are ever *awaited*, Vite's bundler still has to code-split (and, in
// earlier versions of this file, actually embed at build time) all of them,
// ballooning `web/dist`. Building the highlighter from `shiki/core` with an
// explicit, closed list of `import()` calls means only those languages (and
// the two themes) ever become part of this codebase's build graph at all —
// everything else Shiki ships is simply never referenced. The JS regex
// engine (`shiki/engine/javascript`) is used instead of the default
// oniguruma engine so the ~500 KB WASM binary isn't pulled in either.
//
// Type-checked under its own project (see `../../tsconfig.worker.json`,
// referenced from the root `tsconfig.json`) with the `WebWorker` lib rather
// than `tsconfig.app.json`'s `DOM` — the two declare incompatible globals
// (e.g. `self`), so this file is excluded from the app project instead of
// sharing it.

import type { HighlighterCore, ThemeInput } from 'shiki/core';
import { createHighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';

import { HighlightScheduler, createHighlightJob } from './highlightJobs';
import { LANG_LOADERS } from './highlightLangLoaders';
import type { HighlightMessage, HighlightRequest, HighlightResponse, HighlightTheme } from './highlightProtocol';

const THEME_NAMES: Record<HighlightTheme, string> = {
  light: 'github-light',
  dark: 'github-dark',
};

const THEME_LOADERS: Record<HighlightTheme, () => ThemeInput> = {
  light: () => import('@shikijs/themes/github-light'),
  dark: () => import('@shikijs/themes/github-dark'),
};

let highlighterPromise: Promise<HighlighterCore> | null = null;

/** Returns the shared highlighter, creating it on first call. Every request
 * awaits the same in-flight promise, so the (expensive) highlighter is
 * built at most once per worker instance, with every configured language
 * and both themes preloaded. */
function getHighlighter(): Promise<HighlighterCore> {
  highlighterPromise ??= createHighlighterCore({
    themes: [THEME_LOADERS.light(), THEME_LOADERS.dark()],
    langs: Object.values(LANG_LOADERS).map((load) => load()),
    engine: createJavaScriptRegexEngine(),
  });
  return highlighterPromise;
}

// One chunk per turn of the event loop (§2 "ハイライト"), so a cancel or a new
// request posted while a big file is being tokenized is handled before its
// next chunk. The yield is a `MessageChannel` round trip rather than
// `setTimeout(0)`: browsers clamp nested timers (depth > 5) to >= 4 ms, which
// would add up to ~1 s of pure waiting over the 300 chunks of a 60k-line
// file, whereas a posted message is a plain task with no clamping. Tasks from
// different sources are not strictly ordered, but the worker's incoming
// `message` events are not starved by a self-posting loop in practice.
// `setTimeout` is only the fallback if `MessageChannel` is missing.
const yieldChannel = typeof MessageChannel === 'function' ? new MessageChannel() : null;
function yieldThen(fn: () => void): void {
  if (yieldChannel) {
    yieldChannel.port1.onmessage = fn;
    yieldChannel.port2.postMessage(null);
  } else {
    setTimeout(fn, 0);
  }
}

const scheduler = new HighlightScheduler({
  post: (message: HighlightResponse) => self.postMessage(message),
  now: () => performance.now(),
});

let pumping = false;
function pump(): void {
  if (pumping) return;
  pumping = true;
  yieldThen(function step() {
    try {
      scheduler.runOne();
    } finally {
      // `runOne` catches job errors itself; it only throws if posting does,
      // which surfaces as an uncaught worker error (the main thread then
      // gives up on the worker). Either way, never leave `pumping` stuck at
      // true.
      if (scheduler.hasWork()) yieldThen(step);
      else pumping = false;
    }
  });
}

/** Ids whose job is waiting for the highlighter to finish loading (not yet
 * in the scheduler); a cancel in that window removes the id, and the job is
 * then never added. */
const starting = new Set<number>();

async function start({ id, text, lang, theme }: HighlightRequest): Promise<void> {
  starting.add(id);
  try {
    // `Object.hasOwn`, not `lang in LANG_LOADERS` (review fix c9,
    // 2026-09-22): `lang` is attacker-controlled now that it can come from
    // a Markdown fence's info string or a raw `<code class="language-x">`
    // (M4 "Markdown" k1) rather than only this app's own hardcoded
    // `langByExtension.ts` lookups — `in` also matches anything on
    // `Object.prototype` (`toString`, `constructor`, `__proto__`, ...),
    // which `hasOwn` correctly does not.
    if (!Object.hasOwn(LANG_LOADERS, lang)) {
      throw new Error(`unrecognized language: ${lang}`);
    }
    const highlighter = await getHighlighter();
    if (!starting.has(id)) return; // cancelled while the highlighter loaded
    scheduler.add(createHighlightJob(id, text, lang, THEME_NAMES[theme], highlighter));
    pump();
  } catch (err) {
    if (!starting.has(id)) return;
    const response: HighlightResponse = { id, error: err instanceof Error ? err.message : String(err) };
    self.postMessage(response);
  } finally {
    starting.delete(id);
  }
}

self.onmessage = (event: MessageEvent<HighlightMessage>) => {
  const message = event.data;
  if (message.type === 'cancel') {
    starting.delete(message.id);
    scheduler.cancel(message.id);
  } else {
    void start(message);
  }
};
