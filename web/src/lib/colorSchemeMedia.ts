// Markdown's `<picture><source media="(prefers-color-scheme: dark)" …>`
// (docs/design.md §7 "テーマ" → "Markdown の `<picture><source media>`",
// #158): a README's own light/dark image switch is normally evaluated by
// the BROWSER against the OS/webview's `prefers-color-scheme` — the exact
// second-source-of-truth problem `lib/themedSvg.ts` already solved for the
// themed logo SVGs (#155). This module does the same thing for rendered
// Markdown: once `Markdown.tsx`'s `HtmlSegment` has the app's own RESOLVED
// `Theme` (`lib/theme.ts`'s `useTheme()`), it rewrites every `<source
// media>` so the side that agrees with `theme` ALWAYS matches (`all`) and
// the side that disagrees NEVER matches (`not all`), rather than letting
// the browser re-read the OS's own preference underneath it.
//
// Split the same way `lib/markdownUrls.ts` splits its own DOM rewrite:
// `pinColorSchemeMediaQuery` below is a plain string→string function (no
// DOM at all — unit-tested directly, `node` environment) that decides what
// ONE `media` attribute value should become; `pinColorSchemeMedia` is the
// `<template>`-based pass that finds every `<source media>` in a block of
// already-sanitized HTML and applies it (unit-tested separately, under
// `@vitest-environment happy-dom` — see `colorSchemeMedia.dom.test.ts`).

import type { Theme } from './theme';

/** `pinColorSchemeMedia`'s own fast path (same reasoning as
 * `markdownUrls.ts`'s `SENTINEL_MARKER`): most rendered blocks never
 * mention `prefers-color-scheme` at all, so checking this once up front
 * (case-insensitively — an author could write `Prefers-Color-Scheme`, CSS
 * itself doesn't care) skips the `<template>`/`querySelectorAll` pass
 * entirely for them. A `RegExp` (review c10), not `.toLowerCase().includes(...)`
 * — no reason to allocate a whole lowercased copy of a block's HTML just to
 * check for one marker. */
const COLOR_SCHEME_MARKER_RE = /prefers-color-scheme/i;

/** The words Media Queries Level 4 itself excludes from `<media-type>`
 * (`only`/`not`/`and`/`or`/`layer` — none of them a real media type,
 * `screen`/`print`/… being the ordinary ones): `QUERY_STRUCTURE_RE` below
 * can't tell "not screen and (prefers-color-scheme: dark)"'s "not" apart
 * from an ordinary media type at the regex level (both are just
 * `[a-zA-Z][\w-]*` followed by `and`), so this is checked as a second pass
 * in `pinSingleQuery` (review c6) rather than folded into the regex
 * itself. */
const RESERVED_TYPE_WORDS = new Set(['only', 'not', 'and', 'or', 'layer']);

/** One parenthesized `(name: value)` media feature, as a fragment reused
 * inside `QUERY_STRUCTURE_RE` below (built via `RegExp` so the SAME
 * pattern text appears only once) and — capturing this time — as
 * `FEATURE_RE` for pulling `name`/`value` pairs back out of an
 * already-matched feature chain. */
const FEATURE_SRC = String.raw`\(\s*[a-zA-Z-]+\s*:\s*[^()]*\)`;

/**
 * The grammar this module is willing to rewrite, for ONE comma-separated
 * media query (already trimmed): an optional `only <type> and ` or bare
 * `<type> and ` (review c6: `only` is ONLY valid glued to a type — `only
 * (prefers-color-scheme: dark)` on its own doesn't match, since `only`
 * with nothing after it isn't valid CSS either), then one or more
 * parenthesized features joined by a MANDATORY `and` — `[[only] <type>
 * and] (feature) and (feature)…`; two features with no `and` between them
 * (`(…)(…)`) don't match at all. Anything else — `not`, `or`, a
 * nested/malformed parenthesis, a reserved word standing in for `<type>`
 * (`RESERVED_TYPE_WORDS`, checked separately below since the regex alone
 * can't distinguish "not screen and (…)"'s `not` from an ordinary type),
 * or a query that doesn't even mention `prefers-color-scheme` — falls
 * outside this pattern (or is rejected after matching, in
 * `pinSingleQuery` below) and is left completely alone: the real README
 * HTML this app renders is overwhelmingly the plain
 * `(prefers-color-scheme: dark)` form, and OS/webview evaluation of
 * anything fancier is still correct, just not pinned to the app's own
 * theme.
 *
 * Group 1: `only `, only present alongside group 2. Group 2: the `<type>`
 * word (without its trailing ` and `). Group 3: the whole feature chain
 * (captured as ONE span — the capturing parens sit around the repeated
 * group, not inside it, so this still holds the full matched text across
 * every repetition, not just the last).
 */
const QUERY_STRUCTURE_RE = new RegExp(
  // d1: `\s*and\s+` (not `\s+and\s+`) between features — the closing `)`
  // of the previous feature already acts as its own separator, so
  // whitespace before `and` is optional (")and (" matches); `\s+` stays
  // mandatory AFTER `and` (rejecting "and(" with nothing between it and
  // the next feature), and two features with no `and` at all between them
  // (`(…)(…)`) still fail to match, since there's no "and" token there
  // for `\s*and\s+` to find in the first place.
  `^(?:(only\\s+)?([a-zA-Z][\\w-]*)\\s+and\\s+)?(${FEATURE_SRC}(?:\\s*and\\s+${FEATURE_SRC})*)$`,
  'i',
);

/** One `(name: value)` feature inside a matched query's feature chain. */
const FEATURE_RE = /\(\s*([a-zA-Z-]+)\s*:\s*([^()]*)\)/g;

/**
 * Rewrites ONE already-trimmed media query so every `(prefers-color-scheme:
 * light|dark)` feature it names agrees with `theme`, per docs/design.md
 * §7's own worked example. Returns `null` when this exact query is left
 * untouched: it doesn't match `QUERY_STRUCTURE_RE`'s grammar at all, its
 * `<type>` turned out to be a reserved word standing in for a real
 * keyword, it names no `prefers-color-scheme` feature at all, or ANY of
 * the ones it does name has a value that isn't `light`/`dark` (an unknown
 * value like `no-preference` — leave the whole query to the OS/webview
 * rather than guess, review c4).
 *
 * When it DOES apply (review c4 — every named `prefers-color-scheme`
 * feature has a recognized value): the query collapses to the fixed
 * keyword `not all` the moment even ONE of those features mismatches
 * `theme` (an `and`-conjunction is only as true as its least true term —
 * once pinned, a query naming BOTH `(prefers-color-scheme: dark)` and
 * `(prefers-color-scheme: light)` can never match either theme, so it's
 * `not all` for both); only once EVERY named one already agrees with
 * `theme` are they all dropped — `all` if nothing else is left in the
 * query, otherwise the remaining type/features rejoined with ` and ` (a
 * bare surviving type, e.g. `screen`, needs no trailing `and` of its
 * own).
 */
function pinSingleQuery(query: string, theme: Theme): string | null {
  const match = QUERY_STRUCTURE_RE.exec(query);
  if (!match) return null;

  const typeWord = match[2] ?? null;
  if (typeWord && RESERVED_TYPE_WORDS.has(typeWord.toLowerCase())) return null;

  const features: { name: string; value: string }[] = [];
  for (const featureMatch of match[3].matchAll(FEATURE_RE)) {
    features.push({ name: featureMatch[1], value: featureMatch[2].trim() });
  }

  const colorSchemeFeatures = features.filter((f) => f.name.toLowerCase() === 'prefers-color-scheme');
  if (colorSchemeFeatures.length === 0) return null; // Doesn't mention it — nothing to pin.

  const values = colorSchemeFeatures.map((f) => f.value.toLowerCase());
  if (values.some((v) => v !== 'light' && v !== 'dark')) return null; // Unknown value — leave to the OS/webview.
  if (values.some((v) => v !== theme)) return 'not all'; // Any mismatch makes the whole conjunction unsatisfiable.

  // Every named prefers-color-scheme feature already agrees with `theme` — drop them all.
  const remaining = features.filter((f) => f.name.toLowerCase() !== 'prefers-color-scheme').map((f) => `(${f.name}: ${f.value})`);
  const parts = typeWord ? [typeWord, ...remaining] : remaining;
  return parts.length === 0 ? 'all' : parts.join(' and ');
}

/**
 * Splits `media` on its TOP-LEVEL commas only — the ones separating whole
 * comma-separated queries, not one hiding inside a feature's own
 * parentheses (review c8: a Media Queries Level 4 range/`grid`-style value
 * can legitimately contain a comma, e.g. a hypothetical `(foo: a, b)`; a
 * plain `media.split(',')` would split right there, inside the
 * parentheses, giving two bogus query strings instead of one — even
 * though `pinSingleQuery` above would ultimately leave THAT query
 * untouched either way (no colon-less/comma-bearing feature this module
 * recognizes as `prefers-color-scheme`), a sibling query in the SAME
 * `media` value that DOES get rewritten must still rejoin with this one
 * intact, comma and all).
 */
function splitTopLevelQueries(media: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < media.length; i++) {
    const ch = media[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(media.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(media.slice(start));
  return parts;
}

/**
 * Pins every `prefers-color-scheme` feature in `media` (a `<source
 * media="…">` attribute value, possibly several comma-separated queries)
 * to `theme`, via `pinSingleQuery` above, per top-level comma-separated
 * query (`splitTopLevelQueries`). Returns `media` completely unchanged —
 * not just re-serialized — when NONE of its queries actually needed a
 * change (review: preserves the author's original spacing for the common
 * single-query case, and never touches a media value this module doesn't
 * recognize at all).
 */
export function pinColorSchemeMediaQuery(media: string, theme: Theme): string {
  const rawQueries = splitTopLevelQueries(media);
  let changed = false;
  const pinned = rawQueries.map((raw) => {
    const rewritten = pinSingleQuery(raw.trim(), theme);
    if (rewritten === null) return raw.trim();
    changed = true;
    return rewritten;
  });
  return changed ? pinned.join(', ') : media;
}

/**
 * Rewrites every `<source media>` in `html` (already-sanitized Markdown
 * block HTML) so its `prefers-color-scheme` feature(s) agree with `theme`,
 * via `pinColorSchemeMediaQuery` above — `Markdown.tsx`'s `HtmlSegment`
 * calls this (`useMemo([html, theme])`) right before
 * `dangerouslySetInnerHTML`. Never touches anything other than a
 * `<source>` element's `media` ATTRIBUTE (`getAttribute`/`setAttribute`,
 * same as `lib/markdownUrls.ts`'s `rewriteMarkdownBlockHtml` — never the
 * IDL property): body text or code that happens to spell out
 * `(prefers-color-scheme: dark)` is left alone.
 *
 * Parses `html` via a detached `<template>`'s `innerHTML`, not
 * `DOMParser` (review c5 — same reasoning as `lib/search.ts`'s own
 * `defaultExtractHtmlText`, which this mirrors exactly): a `<template>`'s
 * `innerHTML` setter runs the same HTML FRAGMENT parsing algorithm
 * `dangerouslySetInnerHTML` itself uses, whereas
 * `DOMParser.parseFromString(html, 'text/html')` parses `html` as if it
 * were a whole DOCUMENT — among other reshaping, that DOCUMENT parse
 * drops `html`'s OWN leading whitespace (e.g. a block that starts with a
 * newline before its first tag), which would then desync this string from
 * the offsets `lib/search.ts`'s own fragment-parsed `defaultExtractHtmlText`
 * computes against the SAME original `html`. `template.content` is an
 * inert `DocumentFragment` exactly like `DOMParser`'s inert document was
 * (no image starts loading, no script runs), so nothing about the safety
 * story changes — only which parse mode is used.
 *
 * Two fast paths return `html` completely unchanged rather than a
 * `<template>` round-trip's re-serialization (which can itself reformat
 * unrelated markup): no `prefers-color-scheme` substring anywhere in
 * `html` at all (skips creating the `<template>`, same reasoning as
 * `rewriteMarkdownBlockHtml`'s own `SENTINEL_MARKER` check), and the case
 * where a `<template>` pass ran but no `<source media>` in it actually
 * changed (e.g. the marker only appeared in ordinary text).
 */
export function pinColorSchemeMedia(html: string, theme: Theme): string {
  if (!COLOR_SCHEME_MARKER_RE.test(html)) return html;

  const template = document.createElement('template');
  template.innerHTML = html;
  let changed = false;
  template.content.querySelectorAll('source[media]').forEach((el) => {
    const media = el.getAttribute('media');
    if (media === null) return;
    const pinned = pinColorSchemeMediaQuery(media, theme);
    if (pinned !== media) {
      el.setAttribute('media', pinned);
      changed = true;
    }
  });

  return changed ? template.innerHTML : html;
}
