import { useEffect, useState } from 'react';

import type { ShikiLine } from './diffText';
import type { Theme } from './highlighter';
import { tokenizeLines } from './highlighter';

/**
 * Common fence/info-string spellings that don't match
 * `highlightLangLoaders.ts`'s own `LANG_LOADERS` keys exactly, mapped to the
 * key that IS actually loaded there (review fix c9, 2026-09-22) — e.g. a
 * GitHub-flavored ```ts fence. `LspHoverResponse.language` (`"go"`/
 * `"typescript"`, Issue #40) already matches a `LANG_LOADERS` key exactly
 * for both current LSP languages, so this table is otherwise moot for
 * `HoverTooltip`'s signature. Checked directly against
 * `highlightLangLoaders.ts`'s `LANG_LOADERS` before
 * being added here, so this can't silently claim support for a language
 * the worker doesn't actually have (`highlightLangLoaders.test.ts` checks
 * that every target is a `LANG_LOADERS` key). `py` is not aliased: a fence
 * tag `py` passes through unchanged and ends up "unrecognized"; only the
 * full id `python` is loaded.
 *
 * The fence tag this indexes with comes straight from user/GitHub content
 * (a comment's own info string, or a hover's — never serpiff's own code),
 * so this is a plain object lookup only, never used to reach into
 * anything by a computed property path beyond this one flat table.
 */
export const LANG_ALIASES: Readonly<Record<string, string>> = {
  ts: 'typescript',
  js: 'javascript',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  yml: 'yaml',
  rs: 'rust',
  golang: 'go',
  md: 'markdown',
  dockerfile: 'docker',
  makefile: 'make',
  'go.mod': 'gomod',
};

/** `lang`, through [`LANG_ALIASES`] if it has an entry there, else
 * unchanged (including `null`, which `tokenizeLines` already treats as
 * "don't highlight"). */
export function normalizeLang(lang: string | null): string | null {
  if (lang === null) return null;
  // `hasOwn`: `lang` comes from user content, and `constructor` / `toString` must not reach
  // `Object.prototype`.
  return Object.hasOwn(LANG_ALIASES, lang) ? LANG_ALIASES[lang] : lang;
}

/** The three inputs [`useCodeTokens`] resets `tokens` for — see that
 * hook's own doc on why the reset happens during render rather than in an
 * effect. */
interface CodeTokensKey {
  text: string;
  lang: string | null;
  theme: Theme;
}

function sameKey(a: CodeTokensKey, b: CodeTokensKey): boolean {
  return a.text === b.text && a.lang === b.lang && a.theme === b.theme;
}

/**
 * Tokenizes `text` as `lang` (normalized through [`LANG_ALIASES`]) for
 * `theme`, off the render path — shared by every place that renders one
 * self-contained block of code with Shiki (`HoverTooltip`'s signature
 * band, `Markdown`'s `code` segments; M4 "Markdown" k1, docs/design.md
 * §19; and the full-file pane's whole file, §36, with no line cap, #695).
 * `SplitDiff`'s own `useDiffTokens` is a DIFFERENT problem (a whole
 * diff's worth of rows, cached across scroll/re-render in `tokenCache`)
 * and doesn't share this hook.
 *
 * Tokens arrive all at once, after the whole `text` is tokenized, so a
 * large file (the full-file pane) shows as plain text until then. There
 * is no cache here: a theme switch or a re-opened pane tokenizes the
 * whole text again.
 *
 * `null` while pending, when `lang` is `null`/unrecognized, when `text` is
 * empty, or if the Shiki worker has failed outright — see
 * `lib/highlighter.ts`'s own `tokenizeLines` doc; every caller already
 * treats `null` as "render plain text", not as an error.
 *
 * Resets to `null` the instant `text`/`lang`/`theme` change — done by
 * comparing against the last-seen `(text, lang, theme)` DURING RENDER
 * (React's documented "adjusting state when a prop changes" pattern: a
 * `setState` call in the render body itself, not inside an effect) rather
 * than clearing it from inside the async effect below (review fix c10,
 * 2026-09-22). The effect approach left a one-frame (or longer, while the
 * worker round-trip is in flight) window where OLD tokens were shown
 * highlighting the NEW `text` — most visible when the viewer edits their
 * own comment and its Shiki-highlighted code fence briefly kept
 * highlighting the previous body's code before the fresh tokens arrived.
 */
export function useCodeTokens(text: string, lang: string | null, theme: Theme): ShikiLine[] | null {
  const [tokens, setTokens] = useState<ShikiLine[] | null>(null);
  const [prevKey, setPrevKey] = useState<CodeTokensKey>({ text, lang, theme });

  const key: CodeTokensKey = { text, lang, theme };
  if (!sameKey(prevKey, key)) {
    setPrevKey(key);
    setTokens(null);
  }

  useEffect(() => {
    let cancelled = false;
    const abort = new AbortController();
    void (async () => {
      const result = await tokenizeLines(text, normalizeLang(lang), theme, abort.signal);
      if (!cancelled) setTokens(result);
    })();
    return () => {
      cancelled = true;
      abort.abort();
    };
  }, [text, lang, theme]);

  return tokens;
}
