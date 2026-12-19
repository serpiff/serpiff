// The Shiki grammar loader for every language id this app highlights, split
// out of `highlight.worker.ts` so a test can compare its keys with what
// `langByExtension.ts` can return (the worker file itself can't be imported
// from a test: it sets `self.onmessage`). Type-checked under
// `tsconfig.worker.json` (reached through the worker's import) and also
// imported by tests under `tsconfig.app.json`, so it must stay free of both
// DOM and WebWorker globals.

import type { LanguageInput } from 'shiki/core';

import gomod from './grammars/gomod.json';

/** Loader for each language this app recognizes (see `langByExtension.ts`'s
 * tables and `useCodeTokens.ts`'s `LANG_ALIASES` targets) — keys must exactly
 * match the set of lang ids `langByExtension` can return, or a recognized
 * file will silently fall back to plain text (`highlightLangLoaders.test.ts`
 * checks this). These `import()` calls do NOT each become their own
 * separately-fetched lazy chunk: Vite's default `build.worker.format` is
 * `'iife'`, which can't express a dynamic `import()` as a separate chunk (no
 * module syntax in an IIFE), so every one of these — and both themes — gets
 * inlined into the single ~2.5 MB worker chunk instead. That chunk is still
 * only ever fetched once, lazily, the first time `streamTokens` actually
 * runs (see `highlighter.ts`'s `getWorker`), so this is a strictly *coarser*,
 * not worse, version of the old lazy-loading: one request instead of many,
 * for the same total bytes.
 *
 * `gomod` is our own TextMate grammar (`grammars/gomod.json`, docs/design.md
 * §2 "言語の決め方"): Shiki ships none for go.mod / go.work. */
export const LANG_LOADERS: Record<string, () => LanguageInput> = {
  go: () => import('@shikijs/langs/go'),
  gomod: () => gomod,
  typescript: () => import('@shikijs/langs/typescript'),
  tsx: () => import('@shikijs/langs/tsx'),
  javascript: () => import('@shikijs/langs/javascript'),
  jsx: () => import('@shikijs/langs/jsx'),
  json: () => import('@shikijs/langs/json'),
  yaml: () => import('@shikijs/langs/yaml'),
  toml: () => import('@shikijs/langs/toml'),
  markdown: () => import('@shikijs/langs/markdown'),
  rust: () => import('@shikijs/langs/rust'),
  kotlin: () => import('@shikijs/langs/kotlin'),
  swift: () => import('@shikijs/langs/swift'),
  java: () => import('@shikijs/langs/java'),
  csharp: () => import('@shikijs/langs/csharp'),
  python: () => import('@shikijs/langs/python'),
  c: () => import('@shikijs/langs/c'),
  cpp: () => import('@shikijs/langs/cpp'),
  perl: () => import('@shikijs/langs/perl'),
  shellscript: () => import('@shikijs/langs/shellscript'),
  sql: () => import('@shikijs/langs/sql'),
  html: () => import('@shikijs/langs/html'),
  css: () => import('@shikijs/langs/css'),
  make: () => import('@shikijs/langs/make'),
  docker: () => import('@shikijs/langs/docker'),
  cmake: () => import('@shikijs/langs/cmake'),
  just: () => import('@shikijs/langs/just'),
};
