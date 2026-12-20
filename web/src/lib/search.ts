// Pure search logic over a session's diff (docs/design.md §20
// "検索"): compiling a query into a `RegExp`, matching it against one side's
// text without crossing a newline, building the per-file raw/rendered match
// lists (memoized so an unchanged file isn't rescanned), assembling them
// into one screen-order column, stepping next/previous (with wraparound),
// and reattaching "current" across a result-set change (a push, or the
// raw/rendered toggle) by a `{path, kind, ...}` key
// rather than an index — an index would point at the wrong match, or panic,
// the moment the result count itself changes. Framework-free, like
// `hunks.ts`/`decls.ts` — no React, no query client.
//
// 段階 1 covered a `FileDiff`'s own rows / a Markdown `RenderedRow[]`'s own
// blocks only. 段階 2a (this module, `SearchMatch.kind`) added two more kinds
// of node into the SAME screen-order column: a file's own NAME (its header
// text) and a review comment THREAD's body. 段階 2b (below, `PeekSearchMatch`/
// `assemblePeekChainMatches`) adds a FOURTH: the body of an open peek card —
// only the DRAWN portion of a chain (`lib/peekChain.ts`'s `firstVisible` —
// a band/header is never searched), walked in the same nested screen order a
// reader actually sees (`PeekPanel.tsx`'s own recursive render). `lib/useSearch.ts`
// is what actually assembles a file's fileName/line/comment/peek matches into
// one screen-order array per file (it has the `FileEntry`/`Thread`/decl/store
// context this module deliberately doesn't); this module supplies the
// per-kind matching primitives plus `assembleFileMatches`, the ONE merge
// step, so the column can never disagree with what's on screen about the
// order those four kinds interleave in.

import type { DiffRow, MarkdownSegment, RenderedBlock, RenderedRow, Thread } from '../api/types';
import { peekBodyWindowOf } from './peekBody';
import { peekCardId, type PeekChain } from './peekChain';
import type { ShikiToken } from './diffText';
import { dropColorModeOnly } from './colorModeOnly';
import { isMarkdownPath } from './paths';
import type { Theme } from './theme';

// -- compiling ---------------------------------------------------------

export interface SearchOptions {
  query: string;
  /** `Aa` — off means case-insensitive. */
  caseSensitive: boolean;
  /** `.*` — off means `query` is matched literally (escaped before being
   * handed to `RegExp`). */
  regex: boolean;
}

/**
 * `compileSearch`'s result: `'empty'` for a blank query (no search even
 * runs), `'error'` for a `regex: true` query that doesn't parse (`message`
 * is always `'Invalid regex'`; the UI does not show it, it only marks the error and
 * `formatMatchCount` words it in the screen's language), or `'ok'` with the
 * compiled `RegExp` (always global and Unicode-aware — `u`, so `.` and a
 * quantifier match a whole astral character/surrogate pair rather than half
 * of one — every match function below relies on both flags — and, unless
 * `caseSensitive`, case-insensitive). `key` is a cache key for the exact
 * (query, caseSensitive, regex) triple — `searchRawRowsCached`/
 * `searchRenderedRowsCached` use it instead of the `RegExp` object's own
 * identity, which is fresh every `compileSearch` call.
 */
export type CompiledSearch =
  | { type: 'empty' }
  | { type: 'error'; message: string }
  | { type: 'ok'; regex: RegExp; key: string };

/** Escapes every `RegExp` special character so a literal (non-regex) query
 * matches itself exactly. Only escapes the standard `SyntaxCharacter` set
 * (`. * + ? ^ $ { } ( ) | [ ] \`) — every one of those stays a valid
 * (non-throwing) identity escape once `compileSearch` adds the `u` flag,
 * unlike an arbitrary backslash escape of some other character would. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function compileSearch(options: SearchOptions): CompiledSearch {
  if (options.query.length === 0) return { type: 'empty' };
  const pattern = options.regex ? options.query : escapeRegExp(options.query);
  const flags = options.caseSensitive ? 'gu' : 'giu';
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, flags);
  } catch {
    return { type: 'error', message: 'Invalid regex' };
  }
  const key = `${options.regex ? 1 : 0}\u0000${options.caseSensitive ? 1 : 0}\u0000${options.query}`;
  return { type: 'ok', regex, key };
}

type OkSearch = Extract<CompiledSearch, { type: 'ok' }>;

// -- matching text -------------------------------------------------------

export interface TextMatch {
  /** 0-based, inclusive, UTF-16 code unit index within the searched text. */
  start: number;
  /** 0-based, exclusive. */
  end: number;
}

/** Every non-empty match of `regex` (must carry the `g` flag — see
 * `compileSearch`) within one line (no `\n`). A zero-length match (`a*`
 * against text with no `a`, etc.) is never counted, but still advances the
 * scan by one code unit so a pattern that can match empty forever doesn't
 * loop. */
function matchesInLine(line: string, regex: RegExp): TextMatch[] {
  const out: TextMatch[] = [];
  regex.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(line))) {
    if (m[0].length > 0) {
      out.push({ start: m.index, end: m.index + m[0].length });
    } else {
      regex.lastIndex = m.index + 1;
      if (regex.lastIndex > line.length) break;
    }
  }
  return out;
}

/**
 * Every non-empty match of `regex` within `text`, never crossing a `\n`
 * regardless of what the pattern itself could otherwise match (a match
 * spanning two source/rendered lines makes no sense to highlight) — `text`
 * is split into lines first, each searched independently, so even a user
 * regex containing `\s`/`[\s\S]` can't produce a match that spans two
 * lines. `start`/`end` are offsets into the WHOLE `text` (not
 * line-relative) — the line's own starting offset is added back in.
 */
export function matchesInText(text: string, regex: RegExp): TextMatch[] {
  const out: TextMatch[] = [];
  let lineStart = 0;
  for (const line of text.split('\n')) {
    for (const m of matchesInLine(line, regex)) {
      out.push({ start: lineStart + m.start, end: lineStart + m.end });
    }
    lineStart += line.length + 1; // the '\n' `split` consumed
  }
  return out;
}

/**
 * Whether a file is currently shown as a picture rather than as text —
 * `lib/useSearch.ts`'s own gate for skipping a file's raw rows entirely
 * (docs/design.md §20 "検索": search follows what's actually displayed) —
 * this only ever gates a file's LINE content; a `fileName` match still
 * searches such a file's header path text regardless (docs/design.md §20
 * "検索" 段階 2a "a1": "too_large / binary / image files are included"), and
 * a `comment` match doesn't care what the file's body looks like either.
 * Mirrors `lib/imageDiffMode.ts`'s `imageDiffBodyMode` decision: `svgRendered`
 * (persisted) picks the image view for an SVG, and `lfsFallback` (the
 * store's per-path LFS failure, already resolved against the current
 * `head_sha` by `isLfsFallback`) says an LFS image fell back to its pointer's
 * text diff, which is searched like any text (docs/design.md §20 "検索"
 * "範囲", Issue #148). A file not yet rendered has no failure recorded, so it
 * stays an image until it is.
 *
 * `hasImage`: `FileDiff.image !== null` (any image extension, docs/design.md
 * §2 "画像"). `isSvg`: `lib/paths.ts`'s `isSvgPath`. A raster image
 * (`hasImage && !isSvg`) is always a picture — never gated by `svgRendered`,
 * matching `imageDiffBodyMode`'s own `wantsImageView = !isSvg || svgRendered`.
 */
export function isShownAsImage(hasImage: boolean, isSvg: boolean, svgRendered: boolean, lfsFallback = false): boolean {
  return hasImage && !lfsFallback && (!isSvg || svgRendered);
}

// -- raw (source line) matches -------------------------------------------

/** One match within a single file's raw `FileDiff.rows` — no `path`, since
 * these are cached and combined per file (see `searchRawRowsCached`/
 * `toRawSearchMatch`). */
export interface RawFileMatch {
  /** Index into `FileDiff.rows`. */
  row: number;
  /** `'both'` for a context row (same text on both sides, so it's one
   * match, highlighted on both) — never produced for an added/removed/
   * modified/whitespace row, which always splits into up to one `'left'`
   * and one `'right'` match (docs/design.md §2 "インデントだけの変更": a
   * `whitespace` row's two sides differ, by definition — a leading-
   * whitespace-only difference is still a difference — so it's never
   * `'both'` either). */
  side: 'left' | 'right' | 'both';
  /** The matched side's own 1-based line number (`right`'s, for `'both'`). */
  line: number;
  start: number;
  end: number;
}

/**
 * Every match in one file's raw rows, in screen order (row index ascending;
 * within a row, left before right, which `matchesInText`'s own left-to-right
 * scan already gives for free). A context row (`left`/`right` both present,
 * same text by construction) counts once as `'both'`; any other row —
 * added/removed/modified, or `whitespace` (docs/design.md §2 "インデント
 * だけの変更": `left`/`right` both present too, but never the same text) —
 * searches `left`/`right` independently (a `modified`/`whitespace` row's
 * two sides can, and usually do, differ).
 */
export function searchRawRows(rows: DiffRow[], compiled: OkSearch): RawFileMatch[] {
  const out: RawFileMatch[] = [];
  rows.forEach((row, i) => {
    if (row.kind === 'context' && row.left && row.right) {
      for (const m of matchesInText(row.right.text, compiled.regex)) {
        out.push({ row: i, side: 'both', line: row.right.number, start: m.start, end: m.end });
      }
      return;
    }
    if (row.left) {
      for (const m of matchesInText(row.left.text, compiled.regex)) {
        out.push({ row: i, side: 'left', line: row.left.number, start: m.start, end: m.end });
      }
    }
    if (row.right) {
      for (const m of matchesInText(row.right.text, compiled.regex)) {
        out.push({ row: i, side: 'right', line: row.right.number, start: m.start, end: m.end });
      }
    }
  });
  return out;
}

/** At most this many distinct (query, caseSensitive, regex) results are
 * kept cached per `rows`/`RenderedRow[]` array — enough to flip a toggle
 * (case-sensitivity, regex mode) back and forth once without recomputing,
 * without letting every keystroke's own key pile up in memory for the
 * lifetime of the session. */
const MAX_CACHED_KEYS_PER_FILE = 2;

interface CacheEntry<M> {
  /** The extractor the matches were computed with (rendered only) — a theme
   * change swaps it, and html text differs between themes (#188). */
  extract?: ExtractHtmlText;
  key: string;
  matches: M[];
}

/**
 * Shared LRU-ish lookup behind `searchRawRowsCached`/`searchRenderedRowsCached`:
 * at most `MAX_CACHED_KEYS_PER_FILE` entries per `rows` array, most recently
 * used first. `rows` keeps its identity across a session refetch for any
 * file TanStack Query's default structural sharing finds byte-for-byte
 * unchanged from the previous response — a push only breaks identity for
 * the files that actually changed, which is exactly when this SHOULD
 * recompute; every other file's cached matches are reused for free, cache
 * entries and all.
 */
function cachedSearch<Rows extends object, M>(
  cache: WeakMap<Rows, CacheEntry<M>[]>,
  rows: Rows,
  compiled: OkSearch,
  compute: () => M[],
  extract?: ExtractHtmlText,
): M[] {
  let entries = cache.get(rows);
  if (!entries) {
    entries = [];
    cache.set(rows, entries);
  }
  const hit = entries.find((e) => e.key === compiled.key && e.extract === extract);
  if (hit) return hit.matches;
  const matches = compute();
  entries.unshift({ key: compiled.key, matches, extract });
  entries.length = Math.min(entries.length, MAX_CACHED_KEYS_PER_FILE);
  return matches;
}

const rawIndexCache = new WeakMap<DiffRow[], CacheEntry<RawFileMatch>[]>();

/** `searchRawRows`, memoized per (`rows` array identity, `compiled.key`) —
 * see `cachedSearch`'s own doc for the caching/eviction rule. */
export function searchRawRowsCached(rows: DiffRow[], compiled: OkSearch): RawFileMatch[] {
  return cachedSearch(rawIndexCache, rows, compiled, () => searchRawRows(rows, compiled));
}

// -- rendered (Markdown) matches ------------------------------------------

/** Extracts the text a `Block::Html` (or a comment's `html` segment — both
 * are the same sanitized-Markdown-HTML shape, `RenderedBlock`/
 * `MarkdownSegment`) renders as — the same string a viewer would get by
 * selecting that block's content and copying it (its DOM subtree's text
 * nodes, concatenated in document order). Injected so `lib/search.ts` itself
 * stays DOM-free and `search.test.ts` can supply a fake without a browser
 * DOM (this app's vitest suite runs under `environment: 'node'`). See
 * `defaultExtractHtmlText` for the real implementation. */
export type ExtractHtmlText = (html: string) => string;

/** The real `ExtractHtmlText` — it runs in a browser; `lib/useSearch.ts`
 * reaches it through `themedExtractHtmlText` below, which first removes the
 * other theme's `#gh-*-mode-only` elements (#188), so this alone counts the
 * html as given. Parses
 * `html` via a detached `<template>`'s `innerHTML`, not `DOMParser` — a
 * `<template>`'s `innerHTML` setter runs the same HTML **fragment** parsing
 * algorithm any other element's `innerHTML`/`dangerouslySetInnerHTML`
 * setter does (no implied `<html>`/`<head>`/`<body>`, no
 * insertion-mode quirks for content that would only make sense inside a
 * `<table>`), matching exactly how `Markdown.tsx`'s
 * `dangerouslySetInnerHTML` on a plain `<div>` renders the very same
 * string — whereas `DOMParser.parseFromString(html, 'text/html')` parses
 * `html` as if it were a WHOLE DOCUMENT, which can silently reshape/drop
 * markup a fragment parse wouldn't.
 *
 * (Under `themedExtractHtmlText` the html is the block's raw HTML AFTER
 * `dropColorModeOnly`, which `RenderedDiff.tsx` applies to the drawn html
 * before its URL rewrite too.)
 *
 * `html` here is always the block's own RAW HTML (`RenderedBlock.html`,
 * straight from the server) — never `lib/markdownUrls.ts`'s
 * `rewriteMarkdownBlockHtml` output, which is what `RenderedDiff.tsx`'s
 * `HtmlBlockPane` actually mounts (Issue #109 a4, docs/design.md §19
 * "ファイル内の相対 URL"). That's still the right text to search: the
 * rewrite only ever touches `img`/`a` element ATTRIBUTES (`src`/`srcset`/
 * `href`, resolving a relative in-repo URL or a GitHub blob/tree link) and,
 * for an image that can't resolve, swaps the whole `<img>` for a placeholder
 * `<span>` labeled with its `alt` text or filename — an `<img>` carries no
 * text content of its own either way, so neither kind of rewrite ever
 * changes what text a surrounding paragraph/heading/list already has. The
 * rewrite also parses in a `<template>` (Issue #662), so leading whitespace
 * and other text nodes survive it and the drawn text equals what this counts.
 * The placeholder's label is not DOM text either (Issue #251): its `<span>` is
 * empty and `Markdown.module.css` draws `data-label` with a pseudo-element,
 * so the on-screen text and this raw parse's text stay the same and the
 * match ranges counted from here line up with the live DOM (docs/design.md
 * §20 "検索" "範囲"). `RenderedDiff.tsx`'s own
 * `onErrorCapture` handler does rewrite the live DOM after mounting (the
 * SAME broken-image placeholder, for a load failure only the browser can
 * detect) — this function never reads that live DOM at all, so it's
 * unaffected either way. A comment body's own `html` segment (段階 2a "b1")
 * is never rewritten at all — `ThreadCard.tsx`'s `CommentBody` mounts it
 * verbatim via `<Markdown>` — so this same raw-HTML parse is ALSO exactly
 * what's on screen there, not just "close enough".
 */
export function defaultExtractHtmlText(html: string): string {
  const template = document.createElement('template');
  template.innerHTML = html;
  return template.content.textContent ?? '';
}

/** The extractor `useSearch` uses: `defaultExtractHtmlText` over the html
 * AFTER `dropColorModeOnly(html, theme)` (docs/design.md §7 "Markdown の
 * `#gh-dark-mode-only` / `#gh-light-mode-only`", #188) — the DOM `Markdown.tsx`
 * draws has those elements removed, and match offsets are applied to that
 * DOM. One stable function per theme (the caches below key on its identity,
 * so a theme change recomputes). A html without `-mode-only` costs nothing
 * extra. */
const THEMED_EXTRACTORS: Record<Theme, ExtractHtmlText> = {
  light: (html) => defaultExtractHtmlText(dropColorModeOnly(html, 'light')),
  dark: (html) => defaultExtractHtmlText(dropColorModeOnly(html, 'dark')),
};
export function themedExtractHtmlText(theme: Theme): ExtractHtmlText {
  return THEMED_EXTRACTORS[theme];
}

/** Per extractor (a theme change swaps it), per html-carrying object. */
const htmlTextCache = new WeakMap<ExtractHtmlText, WeakMap<object, string>>();

/** `extractHtmlText(html)`, memoized per HTML-CARRYING OBJECT identity
 * (`RenderedBlock`/`MarkdownSegment`, whichever `owner` is) — shared by
 * `blockText` (a rendered diff row's own html block) and `searchCommentSegments`
 * (a comment body's own html segment) so the same block/segment's HTML is
 * parsed at most once regardless of how many distinct queries search it. A
 * `RenderedBlock`/`MarkdownSegment` is immutable for as long as its owning
 * array's identity holds (`RenderedRow[]`'s own structural-sharing guarantee,
 * or `useThreads`'s query-cache one for a `Thread`'s `comments`), so this
 * never needs invalidating, only growing. */
function cachedExtractHtmlText(owner: object, html: string, extractHtmlText: ExtractHtmlText): string {
  let perOwner = htmlTextCache.get(extractHtmlText);
  if (!perOwner) {
    perOwner = new WeakMap();
    htmlTextCache.set(extractHtmlText, perOwner);
  }
  const cached = perOwner.get(owner);
  if (cached !== undefined) return cached;
  const text = extractHtmlText(html);
  perOwner.set(owner, text);
  return text;
}

/** Whether `block` renders as a mermaid DIAGRAM in rendered mode, not text —
 * the same condition `lib/renderedComments.ts`'s `collapseMermaidUnits` and
 * `components/DiffView/RenderedDiff.tsx`'s `CodeBlockPane` use for "is
 * this a diagram" (a non-empty mermaid code block; an EMPTY one, `units.length
 * === 0`, falls back to the ordinary code display and so stays plain
 * searchable text — see `collapseMermaidUnits`'s own doc). docs/design.md
 * §20 "検索": such a block has no displayed TEXT to search in rendered mode
 * — raw mode is unaffected (a mermaid fence is still ordinary source
 * there). */
function isMermaidDiagramBlock(block: RenderedBlock): boolean {
  return block.type === 'code' && block.lang === 'mermaid' && block.units.length > 0;
}

/** `null` for a missing side (a row with no base, or no head, block) OR a
 * mermaid diagram block (`isMermaidDiagramBlock` above — never searched
 * in rendered mode); otherwise the block's own searchable text — `text`
 * verbatim for `code`, `extractHtmlText(html)` for `html`, the latter
 * memoized per `RenderedBlock` object identity (`cachedExtractHtmlText`). */
function blockText(block: RenderedBlock | null, extractHtmlText: ExtractHtmlText): string | null {
  if (!block || isMermaidDiagramBlock(block)) return null;
  if (block.type === 'code') return block.text;
  return cachedExtractHtmlText(block, block.html, extractHtmlText);
}

/** One match within a single file's `RenderedDiffResponse.rows` — same
 * "no `path`, cached/combined per file" convention as `RawFileMatch`. There
 * is no `line`: a rendered block's text has no per-block line numbering the
 * UI can key highlighting off of the way raw rows do (`SearchMatch.line` is
 * `null` for these once converted — see `toRenderedSearchMatch`). */
export interface RenderedFileMatch {
  /** Index into `RenderedDiffResponse.rows`. */
  row: number;
  side: 'base' | 'head' | 'both';
  start: number;
  end: number;
}

/**
 * Every match in one Markdown file's rendered rows, in screen order — same
 * base-before-head convention as raw's left-before-right. A `row.status ===
 * 'unchanged'` row whose base/head block text is IDENTICAL counts once as
 * `'both'`; anything else searches base/head independently (missing sides
 * are simply skipped).
 */
export function searchRenderedRows(
  rows: RenderedRow[],
  compiled: OkSearch,
  extractHtmlText: ExtractHtmlText,
): RenderedFileMatch[] {
  const out: RenderedFileMatch[] = [];
  rows.forEach((row, i) => {
    const baseText = blockText(row.base, extractHtmlText);
    const headText = blockText(row.head, extractHtmlText);
    if (row.status === 'unchanged' && baseText !== null && headText !== null && baseText === headText) {
      for (const m of matchesInText(headText, compiled.regex)) {
        out.push({ row: i, side: 'both', start: m.start, end: m.end });
      }
      return;
    }
    if (baseText !== null) {
      for (const m of matchesInText(baseText, compiled.regex)) {
        out.push({ row: i, side: 'base', start: m.start, end: m.end });
      }
    }
    if (headText !== null) {
      for (const m of matchesInText(headText, compiled.regex)) {
        out.push({ row: i, side: 'head', start: m.start, end: m.end });
      }
    }
  });
  return out;
}

const renderedIndexCache = new WeakMap<RenderedRow[], CacheEntry<RenderedFileMatch>[]>();

/** `searchRenderedRows`, memoized the same way `searchRawRowsCached` is
 * (see `cachedSearch`) — `extractHtmlText`'s identity DOES participate in
 * the cache key (#188): `useSearch` passes `themedExtractHtmlText(theme)`,
 * one stable function per theme, and the text differs between themes, so a
 * theme change must miss. Pass a stable function (not a fresh closure per
 * render) or this never hits. */
export function searchRenderedRowsCached(
  rows: RenderedRow[],
  compiled: OkSearch,
  extractHtmlText: ExtractHtmlText,
): RenderedFileMatch[] {
  return cachedSearch(renderedIndexCache, rows, compiled, () => searchRenderedRows(rows, compiled, extractHtmlText), extractHtmlText);
}

// -- file name matches (段階 2a "a1") --------------------------------------

/** The exact text a file's header shows (`FileHeader.tsx`'s `.path` span) —
 * `path` alone, or `${from} → ${path}` for a rename (`entry.kind.type ===
 * 'renamed'`) — both the old and new path stay searchable in that one
 * string. Pure and framework-free purely so `lib/useSearch.ts` and
 * `search.test.ts` share exactly this formula with `FileHeader.tsx`'s own
 * JSX (`{entry.kind.from} → {entry.path}`) instead of two copies drifting
 * apart. */
export function fileHeaderText(path: string, renameFrom: string | null): string {
  return renameFrom !== null ? `${renameFrom} → ${path}` : path;
}

/**
 * Every match of `compiled` within a file's own header text — a thin,
 * named wrapper over `matchesInText` (a header's path text never contains a
 * newline in practice, but this stays consistent with every other "search
 * one piece of text" entry point in this module rather than being the one
 * exception that calls `matchesInText` directly). No caching: a file's
 * header text is a handful of characters, scanned once per (file, compiled
 * query) — the cost that `searchRawRowsCached`/`searchRenderedRowsCached`
 * exist to avoid (re-scanning thousands of row characters on every
 * keystroke) never applies here.
 */
export function searchFileName(headerText: string, compiled: OkSearch): TextMatch[] {
  return matchesInText(headerText, compiled.regex);
}

// -- comment thread body matches (段階 2a "b1") -----------------------------

/** One match within a single comment's `body_rendered.segments` — `segment`
 * is the index into that array (an html segment's text via
 * `extractHtmlText`, a code segment's own `text` verbatim — the SAME two
 * cases `blockText` above handles for a rendered diff row, minus that
 * function's missing-side branch, which a comment body's segments never
 * have — see `searchCommentSegments`'s own doc for the ONE case they DO
 * share with it, mermaid). No `threadId`/`commentId`/`path` here — those are
 * `lib/useSearch.ts`'s job to attach when converting to a `SearchMatch`
 * (`toCommentSearchMatch`), same "no `path`" convention `RawFileMatch`/
 * `RenderedFileMatch` already follow.
 */
export interface CommentBodyMatch {
  segment: number;
  start: number;
  end: number;
}

/**
 * Every match across one comment's `body_rendered.segments`, in document
 * order (segment index ascending; a single segment's own matches are
 * already left-to-right via `matchesInText`). `extractHtmlText`'s own
 * per-segment result is cached the same way a rendered diff row's html
 * block is (`cachedExtractHtmlText`, keyed on the `MarkdownSegment` object
 * itself) — a `ThreadComment`'s `body_rendered` is immutable for as long as
 * `useThreads`'s query-cache entry holds it, which TanStack Query's default
 * structural sharing keeps stable across an unrelated refetch (a reply
 * added elsewhere, a resolve toggle) for every comment that didn't itself
 * change.
 *
 * A non-empty `code` segment with `lang === 'mermaid'` is skipped entirely
 * (2026-09-25 review, #131) — `Markdown.tsx`'s own `CodeSegment` renders such
 * a segment as a `MermaidDiagram`, not text, the same "renders as a diagram,
 * not the source" rule `blockText`/`isMermaidDiagramBlock` already apply to
 * a rendered diff row's own mermaid block (docs/design.md §20 "検索" 段階
 * 2a "範囲"). Checked on `text.trim()` rather than `blockText`'s own
 * `units.length` (a `MarkdownSegment` carries no `units` at all — only a
 * `RenderedBlock` does): an EMPTY mermaid fence (an opening and closing
 * fence with nothing, or only whitespace, between them) falls
 * back to the ordinary code display in `CodeSegment` too (`lang === 'mermaid'
 * ? <MermaidDiagram .../> : codeInner` still runs, but `MermaidDiagram`
 * itself falls back to plain code for empty input), so it stays searchable
 * exactly like `isMermaidDiagramBlock`'s own "empty mermaid block" carve-out.
 */
export function searchCommentSegments(
  segments: MarkdownSegment[],
  compiled: OkSearch,
  extractHtmlText: ExtractHtmlText,
): CommentBodyMatch[] {
  const out: CommentBodyMatch[] = [];
  segments.forEach((seg, i) => {
    if (seg.type === 'code' && seg.lang === 'mermaid' && seg.text.trim().length > 0) return;
    const text = seg.type === 'html' ? cachedExtractHtmlText(seg, seg.html, extractHtmlText) : seg.text;
    for (const m of matchesInText(text, compiled.regex)) {
      out.push({ segment: i, start: m.start, end: m.end });
    }
  });
  return out;
}

// -- assembling per-file comment matches (段階 2a "b2") ---------------------

/**
 * Every comment match for `threads` (already placed by the caller —
 * `lib/comments.ts`'s `placeThreads`/`lib/renderedComments.ts`'s
 * `placeRenderedThreads`, via `renderedInlineThreadsByRow` for the rendered
 * inline case), all anchored at the same screen-order `row` (an inline
 * placement's own row, or a per-file TAIL sentinel — see `CommentSearchMatch`'s
 * own doc) — thread order preserved, each thread's own comments in order,
 * each comment's own `searchCommentSegments` matches in order. The one place
 * a `Thread`/`ThreadComment` list turns into `CommentSearchMatch`es, so
 * `commentMatchesByRow` below (INLINE) and a file's TAIL comments
 * (`lib/useSearch.ts`) can never diverge in how they walk a thread list.
 */
export function commentMatchesForThreads(
  path: string,
  mode: 'raw' | 'rendered',
  row: number,
  location: 'inline' | 'tail' | 'outdated' | 'file',
  threads: Thread[],
  compiled: OkSearch,
  extractHtmlText: ExtractHtmlText,
): CommentSearchMatch[] {
  const out: CommentSearchMatch[] = [];
  for (const thread of threads) {
    for (const comment of thread.comments) {
      for (const m of searchCommentSegments(comment.body_rendered.segments, compiled, extractHtmlText)) {
        out.push(toCommentSearchMatch(path, mode, row, location, thread.id, comment.id, m));
      }
    }
  }
  return out;
}

/**
 * {@link commentMatchesForThreads} applied to every row of an already
 * row-grouped INLINE placement (raw mode: `lib/comments.ts`'s
 * `PlacedThreads.inline` directly; rendered mode: `lib/renderedComments.ts`'s
 * `renderedInlineThreadsByRow(placed.byUnit)`, which does the row-space
 * translation these two placements otherwise disagree on) — omits a row
 * whose threads produced zero matches (same "no entry for zero" convention
 * `SearchColumn.fileCounts` follows), so `lib/search.ts`'s own
 * `assembleFileMatches` never has to special-case an empty per-row array.
 */
export function commentMatchesByRow(
  path: string,
  mode: 'raw' | 'rendered',
  inlineByRow: Map<number, Thread[]>,
  compiled: OkSearch,
  extractHtmlText: ExtractHtmlText,
): Map<number, CommentSearchMatch[]> {
  const out = new Map<number, CommentSearchMatch[]>();
  for (const [row, threads] of inlineByRow) {
    const matches = commentMatchesForThreads(path, mode, row, 'inline', threads, compiled, extractHtmlText);
    if (matches.length > 0) out.set(row, matches);
  }
  return out;
}

// -- peek body matches (段階 2b, #131) --------------------------------------

/** One match inside an open peek's body — `depth` is the ABSOLUTE depth
 * (index into the `PeekChain`) the line belongs to, `localIndex` its own
 * index into THAT depth's own body rows (`lib/peekBody.ts`'s
 * `sliceDeclBodyRows` output — the same local indexing `PeekPanel.tsx`'s
 * `fromLocalIndex`/DOM (`data-peek-line-row`) use). Produced by
 * {@link assemblePeekChainMatches}, before `lib/useSearch.ts` attaches the
 * chain's own HOST `path`/origin `row` to make a {@link PeekSearchMatch}. */
export interface PeekBodyMatch {
  depth: number;
  /** {@link PeekSearchMatch.cardId} (`lib/peekChain.ts`'s `peekCardId`). */
  cardId: string;
  localIndex: number;
  side: 'left' | 'right' | 'both';
  line: number | null;
  start: number;
  end: number;
  /** Issue #229 (docs/design.md §2 "Unified 表示"): set (only ever `true`)
   * when the body row is a `whitespace` row — its LEFT matches have no line
   * of their own in the Unified layout, so `filterNavigable`'s
   * `isUnifiedLeftHidden` skips them there. Absent otherwise. */
  whitespaceRow?: true;
}

/**
 * Every match inside the DRAWN portion of one peek chain (docs/design.md §20
 * 段階 2b "範囲"/"列の順"): only cards at `depth >= startDepth`
 * (`lib/peekChain.ts`'s `firstVisible(chain)` — a band or a card's own
 * header/label is never searched, only its body) are walked at all, and only
 * for as long as `bodyRowsByDepth(depth)` actually returns a body — a
 * still-loading/errored card (or simply a depth this function wasn't asked
 * about) contributes nothing itself AND stops the walk from ever reaching
 * anything nested inside it, exactly mirroring `PeekPanel.tsx`'s own render
 * (a nested `PeekPanel` only ever mounts inside its parent's `rows.map`,
 * which only runs once that parent's own body is `status === 'ready'`).
 *
 * Screen order ("列の順"): walk the OUTERMOST drawn card's body rows top to
 * bottom (each row's own matches via `searchRawRows`, so left-before-right-
 * then-by-position within a row is inherited for free); the instant a row's
 * local index equals the NEXT depth's own `fromLocalIndex`
 * (`lib/peekChain.ts`'s `PeekLink`), that whole child card's own matches
 * (computed the same way, recursively) are spliced in right there — before
 * moving on to the next row of the current card — mirroring
 * `PeekPanel.tsx`'s own JSX, which renders that same child immediately after
 * that same row.
 */
export function assemblePeekChainMatches(
  chain: PeekChain,
  startDepth: number,
  bodyRowsByDepth: (depth: number) => DiffRow[] | null,
  compiled: OkSearch,
): PeekBodyMatch[] {
  function walk(depth: number): PeekBodyMatch[] {
    const rows = bodyRowsByDepth(depth);
    if (!rows) return [];
    // Issue #152: only the window's rows are searched (docs/design.md §20 段階 2b "範囲"). Indexes stay
    // those of the whole body (`offset`), and the child's origin row is always inside the window.
    const win = peekBodyWindowOf(rows, chain[depth]!, chain[depth + 1]);
    const lineMatches = searchRawRows(win.start === 0 && win.end === rows.length ? rows : rows.slice(win.start, win.end), compiled).map(
      (m) => (win.start === 0 ? m : { ...m, row: m.row + win.start }),
    );
    const childLocalIndex = depth + 1 < chain.length ? chain[depth + 1]!.fromLocalIndex : null;
    const out: PeekBodyMatch[] = [];
    const cardId = peekCardId(chain, depth);
    let li = 0;
    for (let i = win.start; i < win.end; i++) {
      while (li < lineMatches.length && lineMatches[li]!.row === i) {
        const m = lineMatches[li++]!;
        out.push({
          depth,
          cardId,
          localIndex: i,
          side: m.side,
          line: m.line,
          start: m.start,
          end: m.end,
          ...(rows[i]!.kind === 'whitespace' ? { whitespaceRow: true as const } : {}),
        });
      }
      if (childLocalIndex === i) out.push(...walk(depth + 1));
    }
    return out;
  }
  return startDepth < chain.length ? walk(startDepth) : [];
}

// -- the screen-order column ----------------------------------------------

/** One LINE match anywhere in the session's search column (段階 1) —
 * `path` plus whichever of `RawFileMatch`/`RenderedFileMatch` it came from,
 * flattened into one shape (`mode` says which). `line` is `null` for a
 * rendered match (see `RenderedFileMatch`'s own doc). `row` is a raw
 * `FileDiff.rows` index when `mode === 'raw'`, a `RenderedDiffResponse.rows`
 * index when `mode === 'rendered'` — meaningful only against whichever row
 * array `mode` names (never compared across the two — see `SearchMatch`'s
 * own doc on why every kind still carries a `row` in the SAME per-file
 * screen-order sense despite that). */
export interface LineSearchMatch {
  kind: 'line';
  path: string;
  mode: 'raw' | 'rendered';
  row: number;
  side: 'left' | 'right' | 'both' | 'base' | 'head';
  line: number | null;
  start: number;
  end: number;
}

/** One FILE NAME match (段階 2a "a1") — `row` is always `-1`: a file's own
 * name comes before its row 0 in screen order (`assembleFileMatches`'s own
 * doc), and `-1` sorts before every real row index the same way for
 * `lib/search.ts`'s row-ordered helpers (`countMatchesInRows`, `reattachCurrent`'s
 * nearest-by-row fallback) without either of those needing a kind-specific
 * case. */
export interface FileNameSearchMatch {
  kind: 'fileName';
  path: string;
  row: -1;
  start: number;
  end: number;
}

/** One COMMENT THREAD BODY match (段階 2a "b1"/"b2") — `threadId`/`commentId`
 * are GitHub's own node ids (globally unique on their own), `segment` is the
 * index into that comment's `body_rendered.segments` `searchCommentSegments`
 * matched within. `location` says where this thread currently renders:
 * `'inline'` (under the row it's anchored to — `lib/comments.ts`'s
 * `placeThreads`/`lib/renderedComments.ts`'s `placeRenderedThreads`, same
 * gate either placement function already applies) or `'tail'`
 * (`FileDiffSection.tsx`'s `CommentsTail`, outdated/unplaced/every-thread-
 * when-the-rendered-view-can't-place-any) or `'outdated'` (Issue #42: the
 * "Outdated" block right after it, searchable only while open — a `'tail'`
 * match in every other respect) or `'file'` (Issue #801: the "File comments"
 * section under the file header, always open; its `row` is `-1`, like a file
 * name's, so it sorts after the name and before every row). `row` is the thread's own anchor
 * row in whichever row-space `mode` names, for an `'inline'` thread — the
 * SAME row `lib/comments.ts`'s `PlacedThreads.inline`/
 * `lib/renderedComments.ts`'s `PlacedRenderedThreads.byUnit` key it under,
 * so a comment's matches interleave with that row's own line matches
 * exactly where the UI actually puts the thread's card (`assembleFileMatches`).
 * For a `'tail'` thread, `row` is a per-file SENTINEL (`rows.length`/
 * `renderedRows.length` — always past every real row) rather than some
 * arbitrary/undefined value, purely so it still sorts correctly LAST among
 * `countMatchesInRows`'s row-ascending assumption; `assembleFileMatches`
 * itself never reads a tail match's `row` at all (tail matches are appended
 * after everything else unconditionally, in `tailThreads`' own order), so
 * this sentinel only matters to callers working off the ASSEMBLED column
 * (`lib/useSearch.ts`'s per-file/per-row index). */
export interface CommentSearchMatch {
  kind: 'comment';
  path: string;
  mode: 'raw' | 'rendered';
  row: number;
  location: 'inline' | 'tail' | 'outdated' | 'file';
  threadId: string;
  commentId: string;
  segment: number;
  start: number;
  end: number;
}

/** One PEEK BODY match (段階 2b) — `path`/`row` are the chain's own HOST
 * file/origin row (r4, docs/design.md §20 段階 2b "見せ方": a peek's matches
 * count toward the file the CARD is displayed in, never `depth`'s own
 * declaration's file, even when that's a different file entirely — an
 * in-diff line shown both in the main diff and inside a peek of it counts
 * TWICE, once under each). `depth`/`localIndex`/`side` locate the exact line
 * within the chain (`PeekBodyMatch`'s own doc) — together with `row` they're
 * also this match's reattach-by-origin-row identity (`MatchKey`'s own 'peek'
 * variant): closing the peek, or the window sliding past its depth, drops
 * every match at that depth without needing a special case — `reattachCurrent`'s
 * existing generic "same file, same kind, nearest by row" fallback already
 * measures distance by `row`, which is exactly the chain's origin here,
 * fulfilling r8 (docs/design.md §20 段階 2b "辿るかどうか") for free. */
export interface PeekSearchMatch {
  kind: 'peek';
  path: string;
  row: number;
  depth: number;
  /** Which CARD at `depth` this is (#149 e2): `lib/peekChain.ts`'s
   * `peekCardId` — the declarations and `fromLocalIndex`es from the root down
   * to it. `depth`/`localIndex` alone can't tell a card from the one that
   * replaced it (`openAt` on an ancestor) at the same depth, so `MatchKey`
   * carries this too; after a replacement the old "current" no longer matches
   * exactly and `reattachCurrent`'s nearest-by-row rule takes over. */
  cardId: string;
  localIndex: number;
  side: 'left' | 'right' | 'both';
  start: number;
  end: number;
  /** Issue #229 — see {@link PeekBodyMatch.whitespaceRow}. */
  whitespaceRow?: true;
}

/** One match anywhere in the session's search column — a `LineSearchMatch`
 * (段階 1), a `FileNameSearchMatch`/`CommentSearchMatch` (段階 2a), or a
 * `PeekSearchMatch` (段階 2b). Every kind carries `path`/`row`/`start`/`end` —
 * `row` in the SAME "this match's position within its own file's screen
 * order" sense across all four (a file name is always `-1`, a comment's is
 * its anchor row or a past-the-end tail sentinel, a peek's is its chain's own
 * origin row — see each kind's own doc) — so the row-ordered helpers below
 * (`countMatchesInRows`, `firstMatchIndexFromOrigin`, `reattachCurrent`'s
 * generic fallback) work identically over the whole column without a
 * kind-specific branch, even though only a `'line'` match's `row` is ever an
 * index a UI component itself indexes `FileDiff.rows`/`RenderedRow[]` with
 * directly.
 */
export type SearchMatch = LineSearchMatch | FileNameSearchMatch | CommentSearchMatch | PeekSearchMatch;

export function toRawSearchMatch(path: string, m: RawFileMatch): LineSearchMatch {
  return { kind: 'line', path, mode: 'raw', row: m.row, side: m.side, line: m.line, start: m.start, end: m.end };
}

export function toRenderedSearchMatch(path: string, m: RenderedFileMatch): LineSearchMatch {
  return { kind: 'line', path, mode: 'rendered', row: m.row, side: m.side, line: null, start: m.start, end: m.end };
}

export function toFileNameSearchMatch(path: string, m: TextMatch): FileNameSearchMatch {
  return { kind: 'fileName', path, row: -1, start: m.start, end: m.end };
}

/**
 * `matches` (a file's own `FileNameSearchMatch[]`, offsets into
 * `fileHeaderText`'s FULL string) narrowed down to the portion that
 * overlaps the DISPLAYED BASENAME — `FileTree.tsx`'s own row text, just
 * `path.split('/').pop()`, never the full path or a rename's `from` half —
 * docs/design.md §20 "検索" 段階 2a "a5": "ツリーでは...ファイル名（新しい方の
 * パス）の表示部分と重なる一致だけをハイライトし、ディレクトリ行は一切ハイラ
 * イトしない" (directory rows simply never call this at all). The basename
 * is always `headerText`'s own SUFFIX (`fileHeaderText`'s own doc: the
 * CURRENT path — never the rename `from` half — always comes last), so this
 * only needs `headerText.length`/`basename.length`, not the rename/path
 * split itself. Each returned piece keeps the ORIGINAL match's own absolute
 * `origStart` alongside the basename-relative `start`/`end` — a match's "is
 * this current" identity (`currentInFileName`) is keyed off its offset into
 * the FULL header text, which a basename-relative offset alone can't
 * recover. A match entirely outside the basename (e.g. one that only hits
 * the rename's `from` half) contributes nothing.
 */
export function fileNameMatchesInBasename(
  matches: FileNameSearchMatch[],
  headerTextLength: number,
  basenameLength: number,
): Array<{ start: number; end: number; origStart: number }> {
  const basenameStart = headerTextLength - basenameLength;
  const out: Array<{ start: number; end: number; origStart: number }> = [];
  for (const m of matches) {
    const start = Math.max(m.start, basenameStart);
    const end = Math.min(m.end, headerTextLength);
    if (start < end) out.push({ start: start - basenameStart, end: end - basenameStart, origStart: m.start });
  }
  return out;
}

export function toCommentSearchMatch(
  path: string,
  mode: 'raw' | 'rendered',
  row: number,
  location: 'inline' | 'tail' | 'outdated' | 'file',
  threadId: string,
  commentId: string,
  m: CommentBodyMatch,
): CommentSearchMatch {
  return { kind: 'comment', path, mode, row, location, threadId, commentId, segment: m.segment, start: m.start, end: m.end };
}

/** `assemblePeekChainMatches`'s own `PeekBodyMatch[]` output, converted to
 * `PeekSearchMatch`es by attaching the chain's HOST `path`/origin `row` —
 * see `PeekSearchMatch`'s own doc for why those two (not `depth`'s own
 * declaration/file) are what the match is keyed/counted by. */
export function toPeekSearchMatch(path: string, row: number, m: PeekBodyMatch): PeekSearchMatch {
  return {
    kind: 'peek',
    path,
    row,
    depth: m.depth,
    cardId: m.cardId,
    localIndex: m.localIndex,
    side: m.side,
    start: m.start,
    end: m.end,
    ...(m.whitespaceRow ? { whitespaceRow: true as const } : {}),
  };
}

/**
 * Merges one file's fileName/line/comment/peek matches into the ONE
 * screen-order array `buildSearchColumn` appends for that file (docs/design.md
 * §20 段階 2a "列の順" / 段階 2b "列の順"): the file's own name first, then —
 * walking every row that has a line match, an inline comment, OR an open
 * peek, ascending — that row's line matches, then its inline comment matches
 * (in `inlineCommentsByRow`'s own per-row order, which `lib/useSearch.ts`
 * builds in thread/comment/segment order — this function never reorders
 * within a row's own comment list), then finally (r3) that row's own peek
 * body matches (in `peeksByRow`'s own already-screen-ordered per-row array —
 * `assemblePeekChainMatches`'s own output, converted) — then, once every row
 * is done, every TAIL comment match, in `tailComments`'s own order (already
 * file/thread/comment/segment order — see that param's own doc). A peek never
 * has a TAIL counterpart — `PeekSearchMatch.row` is always a real origin row,
 * never a past-the-end sentinel — so `peeksByRow` only ever contributes
 * within the per-row walk.
 *
 * `lineMatches` must already be sorted ascending by `row` (true for free:
 * `toRawSearchMatch`/`toRenderedSearchMatch` are applied over
 * `searchRawRows`/`searchRenderedRows`'s own row-ascending output). Walking
 * the UNION of `lineMatches`' rows, `inlineCommentsByRow`'s keys, and
 * `peeksByRow`'s keys (rather than every row 0..rows.length, which would cost
 * O(rows) per file per keystroke even for a file with zero matches) keeps
 * this O(matches), same complexity class as `buildSearchColumn` itself.
 */
export function assembleFileMatches(
  fileNameMatches: FileNameSearchMatch[],
  lineMatches: LineSearchMatch[],
  inlineCommentsByRow: Map<number, CommentSearchMatch[]>,
  peeksByRow: Map<number, PeekSearchMatch[]>,
  tailComments: CommentSearchMatch[],
  fileComments: CommentSearchMatch[] = [],
): SearchMatch[] {
  const rows = new Set<number>();
  for (const m of lineMatches) rows.add(m.row);
  for (const row of inlineCommentsByRow.keys()) rows.add(row);
  for (const row of peeksByRow.keys()) rows.add(row);
  const sortedRows = [...rows].sort((a, b) => a - b);

  // Issue #801: the "File comments" section sits right under the header, above every row.
  const out: SearchMatch[] = [...fileNameMatches, ...fileComments];
  let li = 0;
  for (const row of sortedRows) {
    while (li < lineMatches.length && lineMatches[li]!.row === row) out.push(lineMatches[li++]!);
    const inline = inlineCommentsByRow.get(row);
    if (inline) out.push(...inline);
    const peek = peeksByRow.get(row);
    if (peek) out.push(...peek);
  }
  out.push(...tailComments);
  return out;
}

/** The cap on NAVIGABLE matches (the ones `navColumn` keeps — docs/design.md
 * §20 "範囲", Issue #803): a session-wide search has no other backstop
 * against a pattern that matches constantly across a huge diff. Matches
 * hidden by a fold / collapsed file / `h` don't count toward it. */
export const MAX_MATCHES = 10_000;

export interface SearchColumn {
  /** Screen order. Holds every match of the files it covers, navigable or
   * not (a closed gap's matches feed the gap's own count), except: a
   * collapsed / `h`-hidden file contributes only its file-name matches
   * (`FileMatchSource.count` carries its body's count instead), and once
   * truncated the column ends at the `MAX_MATCHES`-th navigable match. */
  matches: SearchMatch[];
  /** `matches.length`. (`navColumn.total` is the navigable count the UI
   * shows.) */
  total: number;
  /** There are MORE than `MAX_MATCHES` navigable matches. Exactly
   * `MAX_MATCHES` of them is not truncated. */
  truncated: boolean;
  /** Per-file match count for a file header's `N matches` and the file tree
   * (§20 段階 2a "a5": file-name/comment matches count too): the file's full
   * count for a collapsed / `h`-hidden file (`FileMatchSource.count`), else
   * what actually made it into `matches` (a file cut short by truncation
   * gets its partial count). A file with zero matches has no entry, and
   * neither does any file after the truncation point (the column ends there,
   * so those files have no badge). */
  fileCounts: Map<string, number>;
}

/** One file's contribution — `buildSearchColumn`'s input, one entry per
 * file, in the SAME screen order as the files themselves (the diff
 * pane/tree's own order). Deliberately a flat `matches: SearchMatch[]` of
 * one `SearchMatch` shape (`assembleFileMatches`'s own output): the
 * conversion and the fileName/comment merge already happened, so
 * `buildSearchColumn` only needs to concatenate, cap and count. */
export interface FileMatchSource {
  path: string;
  /** Screen order. What goes into the column for this file. */
  matches: SearchMatch[];
  /** Whether a match is navigable (`isMatchNavigable`); every match counts
   * as navigable when omitted. */
  isNavigable?: (m: SearchMatch) => boolean;
  /** The file's count for `fileCounts` when it differs from `matches.length`
   * — a collapsed / `h`-hidden file, whose body matches are only counted,
   * never put in `matches`. */
  count?: number;
}

/**
 * Concatenates each file's matches (in the given file order) into one
 * screen-order column, capping NAVIGABLE matches at `MAX_MATCHES`
 * (Issue #803): a hidden match never counts toward the cap, so a few
 * collapsed generated files can't use up the room that displayed matches
 * need.
 *
 * `files` is pulled lazily, so a caller can defer a file's (expensive) match
 * building until it is reached. After the `MAX_MATCHES`-th navigable match
 * the remaining files are still pulled, but only until one more navigable
 * match turns up: that proves the column is truncated, and the column is
 * cut right after the `MAX_MATCHES`-th (nothing later goes in, hidden or
 * not) and nothing further is pulled. If none turns up there is nothing to
 * truncate, so everything that followed the `MAX_MATCHES`-th (hidden
 * matches only) joins the column after all.
 */
export function buildSearchColumn(files: Iterable<FileMatchSource>): SearchColumn {
  const matches: SearchMatch[] = [];
  const fileCounts = new Map<string, number>();
  let navigable = 0;
  let truncated = false;
  // Everything after the MAX_MATCHES-th navigable match, held back until we
  // know whether a navigable match follows it (see above).
  const held: Array<{ f: FileMatchSource; from: number }> = [];
  const commit = (f: FileMatchSource, from: number, to: number) => {
    for (let i = from; i < to; i++) matches.push(f.matches[i]!);
    const count = f.count ?? to;
    if (count > 0) fileCounts.set(f.path, count);
  };
  outer: for (const f of files) {
    const nav = f.isNavigable ?? (() => true);
    if (navigable < MAX_MATCHES) {
      for (let i = 0; i < f.matches.length; i++) {
        if (!nav(f.matches[i]!)) continue;
        if (++navigable === MAX_MATCHES) {
          // Cut here for now: this file's matches up to and including `i`.
          commit(f, 0, i + 1);
          held.push({ f, from: i + 1 });
          for (let j = i + 1; j < f.matches.length; j++) {
            if (nav(f.matches[j]!)) {
              truncated = true;
              break outer;
            }
          }
          continue outer;
        }
      }
      commit(f, 0, f.matches.length);
      continue;
    }
    // Past the cap: is there a navigable match in this file?
    if (f.matches.some(nav)) {
      truncated = true;
      break;
    }
    held.push({ f, from: 0 });
  }
  if (!truncated) {
    // No navigable match followed the cap: the held hidden matches stay.
    for (const { f, from } of held) {
      for (let i = from; i < f.matches.length; i++) matches.push(f.matches[i]!);
      if (from === 0) {
        const count = f.count ?? f.matches.length;
        if (count > 0) fileCounts.set(f.path, count);
      } else if (f.count === undefined) {
        fileCounts.set(f.path, f.matches.length);
      }
    }
  }
  return { matches, total: matches.length, truncated, fileCounts };
}

/** The index of the first element whose `row` is `>= target` (a standard
 * binary "lower bound" search) — `matches.length` if every element's `row`
 * is smaller. Requires `matches` sorted ascending by `row`, which every
 * caller of `countMatchesInRows` below already gets for free: a file's own
 * slice of `SearchColumn.matches` is built by `assembleFileMatches`/
 * `buildSearchColumn`, both of which preserve row-ascending order (a file
 * name's `-1` first, a tail comment's past-the-end sentinel last). */
function lowerBoundByRow(matches: Array<{ row: number }>, target: number): number {
  let lo = 0;
  let hi = matches.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (matches[mid].row < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Matches of one file within `matches` whose `row` falls in `[start, end)`
 * — a folded gap's own "N matches" count (called once per mounted gap/fold
 * row while the search bar is open, so an O(log n) binary
 * search here — `matches` is already row-sorted, see `lowerBoundByRow`'s
 * own doc — matters more than the O(n) linear scan this used to be, for a
 * file with thousands of matches). Takes a plain array (typically one
 * file's own slice of `SearchColumn.matches`) rather than the whole
 * column — the caller already knows which file/rows it's asking about.
 * Naturally includes an INLINE comment match anchored to a row within
 * `[start, end)` (docs/design.md §20 "検索" 段階 2a: a gap swallowing a row
 * swallows that row's own thread cards too, so its count should say so) —
 * a TAIL comment's sentinel `row` never falls within any real `[start,
 * end)` range, so it's correctly excluded without this needing a
 * kind-specific check.
 */
export function countMatchesInRows(matches: Array<{ row: number }>, start: number, end: number): number {
  return lowerBoundByRow(matches, end) - lowerBoundByRow(matches, start);
}

// -- "current" identity, next/prev, reattaching --------------------------

/** A match's identity independent of its position in `SearchColumn.matches`
 * — held as a key, not an index, because the index of the SAME logical
 * match shifts (or stops existing) the moment the result set changes.
 * Mirrors `SearchMatch`'s own three-`kind` union, dropping only `end`
 * (identity needs a match's START, never how far it extends). Every kind
 * still carries `row` (a file name's always `-1`) even though `'comment'`'s
 * own `sameKey` below deliberately does NOT compare it — a `Thread`/
 * `ThreadComment`'s own `threadId`/`commentId` (GitHub node ids) already
 * uniquely identify a comment on their own, so NOT comparing `row`/`mode`/
 * `location` keeps a comment's identity stable across a raw/rendered toggle
 * even though its row/placement is recomputed against the other view —
 * `row` is kept on the KEY regardless purely so `reattachCurrent`'s generic
 * nearest-by-row fallback has something to measure distance from once a
 * comment's own EXACT match is gone (its identity fields alone don't say
 * where it used to sit on screen). A `'peek'` key (段階 2b) carries every one
 * of `PeekSearchMatch`'s own fields (unlike `'comment'`, nothing is dropped
 * from its identity) — a peek's `depth`/`localIndex` genuinely IS where it
 * sits (and `cardId`, #149 e2, is WHICH card sits there: replacing an ancestor
 * must not hand "current" to the replacement at the same depth/index), not
 * derived state that can go stale across some other toggle the way
 * a comment's row/placement can across raw/rendered, so there's no reason to
 * loosen the comparison; `row` (the chain's own origin row) still doubles as
 * `reattachCurrent`'s nearest-by-row measure once the exact card closes. */
export type MatchKey =
  | { kind: 'fileName'; path: string; row: -1; start: number }
  | { kind: 'line'; path: string; mode: 'raw' | 'rendered'; side: LineSearchMatch['side']; row: number; line: number | null; start: number }
  | { kind: 'comment'; path: string; row: number; threadId: string; commentId: string; segment: number; start: number }
  | { kind: 'peek'; path: string; row: number; depth: number; cardId: string; localIndex: number; side: PeekSearchMatch['side']; start: number };

export function matchKey(m: SearchMatch): MatchKey {
  if (m.kind === 'line') return { kind: 'line', path: m.path, mode: m.mode, side: m.side, row: m.row, line: m.line, start: m.start };
  if (m.kind === 'fileName') return { kind: 'fileName', path: m.path, row: -1, start: m.start };
  if (m.kind === 'peek') return { kind: 'peek', path: m.path, row: m.row, depth: m.depth, cardId: m.cardId, localIndex: m.localIndex, side: m.side, start: m.start };
  return { kind: 'comment', path: m.path, row: m.row, threadId: m.threadId, commentId: m.commentId, segment: m.segment, start: m.start };
}

function sameKey(a: MatchKey, b: MatchKey): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'fileName') return b.kind === 'fileName' && a.path === b.path && a.start === b.start;
  if (a.kind === 'comment') {
    return (
      b.kind === 'comment' &&
      a.threadId === b.threadId &&
      a.commentId === b.commentId &&
      a.segment === b.segment &&
      a.start === b.start
    );
  }
  if (a.kind === 'peek') {
    return (
      b.kind === 'peek' &&
      a.path === b.path &&
      a.row === b.row &&
      a.depth === b.depth &&
      a.cardId === b.cardId &&
      a.localIndex === b.localIndex &&
      a.side === b.side &&
      a.start === b.start
    );
  }
  return (
    b.kind === 'line' &&
    a.path === b.path &&
    a.mode === b.mode &&
    a.side === b.side &&
    a.row === b.row &&
    a.line === b.line &&
    a.start === b.start
  );
}

/** The index of the match `key` identifies within `column.matches`, or `-1`
 * if it's no longer there (the file/match disappeared — see
 * `reattachCurrent`, which is what recovers from that). */
export function indexOfMatch(column: SearchColumn, key: MatchKey): number {
  return column.matches.findIndex((m) => sameKey(matchKey(m), key));
}

/**
 * `null` if none of `matches` (one displayed ROW's own LINE matches) is the
 * "current" one, else that match's own `side`/`start`, packed into a single
 * string rather than a fresh object each call (docs/design.md §20 "検索": a
 * `Row`/`RowItem` subscribes to this directly —
 * `useAppStore(s => currentInRow(searchMatches, s.searchCurrent))` — so
 * zustand's default `Object.is` equality can skip re-rendering a row whose
 * own current-ness didn't change; a freshly allocated object/array would
 * compare unequal on every store update regardless of its contents,
 * defeating that). Pairs with {@link parseCurrentInRow}. `matches` is
 * typed to `LineSearchMatch[]` (not the whole `SearchMatch` union) since a
 * raw/rendered row's own text is the only thing `Row`/`RowItem` ever
 * highlight this way — a `'fileName'`/`'comment'` "current" never matches
 * anything in here regardless (see `currentInFileName`/`currentInComment`
 * for those). */
export function currentInRow(matches: LineSearchMatch[], current: MatchKey | null): string | null {
  if (!current || matches.length === 0) return null;
  for (const m of matches) {
    if (sameKey(matchKey(m), current)) return `${m.side}\u0000${m.start}`;
  }
  return null;
}

/** Unpacks {@link currentInRow}'s own string back into the plain
 * `side`/`start` primitives `Row`/`RowItem` actually render with. */
export function parseCurrentInRow(key: string | null): { side: LineSearchMatch['side'] | null; start: number | null } {
  if (key === null) return { side: null, start: null };
  const sep = key.indexOf('\u0000');
  return { side: key.slice(0, sep) as LineSearchMatch['side'], start: Number(key.slice(sep + 1)) };
}

/** `currentInRow`'s own counterpart for a FILE HEADER's path text
 * (`FileHeader.tsx`/`FileTree.tsx`'s own file-row basename, docs/design.md
 * §20 "検索" 段階 2a "a5") — `null` unless `current` is a `'fileName'` match
 * for exactly this file at exactly this `start` offset; the packed string
 * is just `start` (a file's header text has no "side" to also encode the
 * way a diff row's does). Same "primitive, not an object" perf reasoning as
 * `currentInRow`. */
export function currentInFileName(matches: FileNameSearchMatch[], current: MatchKey | null): string | null {
  if (!current || matches.length === 0) return null;
  for (const m of matches) {
    if (sameKey(matchKey(m), current)) return `${m.start}`;
  }
  return null;
}

/** `currentInRow`'s own counterpart for one comment's rendered body
 * (`ThreadCard.tsx`'s `CommentBody`, docs/design.md §20 "検索" 段階 2a
 * "b5") — `null` unless `current` is a `'comment'` match for exactly this
 * `(threadId, commentId)`; the packed string is `${segment}\0${start}`
 * (a comment body can have several `MarkdownSegment`s, so `segment` alone
 * disambiguates two segments' matches that happen to share a `start`). */
export function currentInComment(matches: CommentSearchMatch[], current: MatchKey | null): string | null {
  if (!current || matches.length === 0) return null;
  for (const m of matches) {
    if (sameKey(matchKey(m), current)) return `${m.segment}\u0000${m.start}`;
  }
  return null;
}

/** `currentInRow`'s own counterpart for one peek body LINE (段階 2b,
 * `PeekPanel.tsx`'s `PeekLine`) — packed in the exact SAME `${side}\0${start}`
 * shape `currentInRow` uses (a peek body line has a `side`, just like a
 * diff row does), so `PeekLine` reuses {@link parseCurrentInRow} to unpack it
 * rather than this module needing a second parser for an identical shape. */
export function currentInPeekLine(matches: PeekSearchMatch[], current: MatchKey | null): string | null {
  if (!current || matches.length === 0) return null;
  for (const m of matches) {
    if (sameKey(matchKey(m), current)) return `${m.side}\u0000${m.start}`;
  }
  return null;
}

/**
 * Steps from `currentIndex` (an index into `column.matches`, or `-1` for
 * "nothing selected yet — start from the appropriate end") to the
 * next/previous match, wrapping around. Returns `-1` for an empty column.
 */
export function stepMatch(column: SearchColumn, currentIndex: number, direction: 'next' | 'prev'): number {
  const n = column.matches.length;
  if (n === 0) return -1;
  if (currentIndex < 0) return direction === 'next' ? 0 : n - 1;
  return direction === 'next' ? (currentIndex + 1) % n : (currentIndex - 1 + n) % n;
}

/**
 * A "restart from the screen's current top row" jump — either the very
 * first Enter/Shift+Enter while nothing is "current" yet, or (docs/design.md
 * §20 "検索" "起点") any later one where "いま" has scrolled off screen:
 * from `origin` (freshly measured right at THAT keypress —
 * `SearchBar.tsx`'s `restartOriginIfCurrentOffscreen`/`measureOrigin`),
 * Enter goes to the first match AT OR AFTER it, Shift+Enter to the nearest
 * one BEFORE it — wrapping around if there isn't one. `orderedPaths` is the
 * full screen-order file list (not just files with matches) — needed to
 * place `origin.path` in the order even when that file itself has zero
 * matches. Returns the index into `column.matches` to land on, or `-1` for
 * an empty column.
 *
 * `origin.row` compares directly against every kind's own `row` (a file
 * name's `-1`, an inline comment's anchor row, a tail comment's past-the-end
 * sentinel — see `SearchMatch`'s own doc) — `origin` itself only ever names
 * an on-screen CONTENT row (`lib/searchOrigin.ts`'s `computeSearchOrigin`
 * measures actual `Row`/`RenderedDiff` row elements, never a file header or
 * a thread card), so this still finds exactly the right split point without
 * needing to know which kind it's comparing against on the match side. ONE
 * exception (n1, 2026-09-25 review): `origin.row === 0` (the screen's top
 * row is the very FIRST row of `origin.path`) also counts THAT file's own
 * file-name match (`row: -1`) as "at or after" — the header sits immediately
 * above row 0, so it's just as much on screen as row 0 itself is; without
 * this, `next` from exactly that origin skipped straight past a file name
 * match sitting right there at the top of the visible area. `prev` needs no
 * matching exception: `-1 <= 0` already holds under the plain `m.row <=
 * origin.row` comparison.
 */
export function firstMatchIndexFromOrigin(
  orderedPaths: string[],
  column: SearchColumn,
  origin: { path: string; row: number } | null,
  direction: 'next' | 'prev',
): number {
  const n = column.matches.length;
  if (n === 0) return -1;
  if (!origin) return direction === 'next' ? 0 : n - 1;

  const filePos = new Map<string, number>();
  orderedPaths.forEach((p, i) => filePos.set(p, i));
  const originIdx = filePos.get(origin.path);
  const posOf = (path: string): number => filePos.get(path) ?? -1;

  const atOrAfterOrigin = (m: SearchMatch): boolean => {
    if (originIdx === undefined) return true; // origin's own file is unknown — no ordering to compare against
    const pos = posOf(m.path);
    if (pos !== originIdx) return pos > originIdx;
    if (m.row === -1 && origin.row === 0) return true; // n1: the file name is right there above row 0
    return m.row >= origin.row;
  };
  const atOrBeforeOrigin = (m: SearchMatch): boolean => {
    if (originIdx === undefined) return true;
    const pos = posOf(m.path);
    return pos < originIdx || (pos === originIdx && m.row <= origin.row);
  };

  if (direction === 'next') {
    const idx = column.matches.findIndex(atOrAfterOrigin);
    return idx >= 0 ? idx : 0; // wrap
  }
  for (let i = n - 1; i >= 0; i--) {
    if (atOrBeforeOrigin(column.matches[i])) return i;
  }
  return n - 1; // wrap
}

/** `raw`: `side === 'both'` counts as `'right'` when comparing sides for
 * `reattachCurrent` — a context row's own match already carries `right`'s
 * line number (see `RawFileMatch.line`'s doc), so treating the two as the
 * same side for "nearest on the same side" is consistent with that. */
function effectiveRawSide(side: LineSearchMatch['side']): LineSearchMatch['side'] {
  return side === 'both' ? 'right' : side;
}

/** Nearest-by-line-number pick within `pool` (all the same file/side). */
function nearestByLine(pool: LineSearchMatch[], curLine: number): LineSearchMatch {
  let best = pool[0]!;
  let bestDiff = Math.abs((best.line ?? 0) - curLine);
  for (const m of pool) {
    const diff = Math.abs((m.line ?? 0) - curLine);
    if (diff < bestDiff) {
      best = m;
      bestDiff = diff;
    }
  }
  return best;
}

/** Nearest-by-`row` pick within `pool` (any kind — the generic fallback
 * `reattachCurrent` uses once a same-side/same-line pick either doesn't
 * apply — non-`'line'` kinds have no side/line at all — or found nothing).
 * Same tie-break as `nearestByLine`: the FIRST element seen at the smallest
 * distance wins, i.e. `pool`'s own (screen) order breaks a tie. */
function nearestByRow(pool: SearchMatch[], curRow: number): SearchMatch {
  let best = pool[0]!;
  let bestDiff = Math.abs(best.row - curRow);
  for (const m of pool) {
    const diff = Math.abs(m.row - curRow);
    if (diff < bestDiff) {
      best = m;
      bestDiff = diff;
    }
  }
  return best;
}

/**
 * Recomputes what "current" should point at after the result set changed
 * underneath it (a push, the raw/rendered toggle, `hideComments`, a thread
 * being deleted/resolved-and-refetched, ...) — editing the query text, or
 * flipping Aa/`.*`, clears `current` outright instead of calling this; see
 * `store.ts`). In order:
 *
 * 1. If `current` is EXACTLY still in `column` (`indexOfMatch >= 0`),
 *    returns the MATCHING COLUMN ENTRY's own key (n7, 2026-09-25 review) —
 *    for `'line'`/`'fileName'` this is always deeply equal to `current`
 *    itself (their identity fields ARE their whole key), but for
 *    `'comment'` — whose identity (`threadId`/`commentId`/`segment`/`start`)
 *    deliberately ignores `row` (`MatchKey`'s own doc) — `current.row` can
 *    be STALE (the exact same comment moved to a different row, or to the
 *    tail sentinel, across a raw/rendered toggle) even while still counting
 *    as "the same match"; refreshing it here is what keeps a LATER
 *    nearest-by-row reattach (case 3 below) comparing against where the
 *    comment actually is now, not where it used to be.
 * 2. `current.kind === 'line'` AND the file still has at least one `'line'`
 *    match: the ORIGINAL 段階 1 rule — same file, DIFFERENT mode (the
 *    raw/rendered toggle moved this file to the other one): the file's own
 *    first LINE match, since raw/rendered positions don't correspond at
 *    all; same file, SAME mode: the nearest match on the SAME side (raw:
 *    line number, `'both'` counted as `'right'`; rendered: row number) —
 *    falling back to the nearest on ANY side within the file if that side
 *    has nothing left.
 * 3. Otherwise (`current.kind` is `'fileName'`/`'comment'`, or it WAS
 *    `'line'` but every line match in this file is gone — e.g. the file
 *    became `too_large`/binary/an image, or every row that used to match
 *    stopped): docs/design.md §20 "検索" 段階 2a — "same file → nearest
 *    match in screen order (prefer same kind)": the nearest-by-`row` match
 *    among matches of the SAME `kind`, or (none left of that kind either)
 *    the nearest-by-`row` match of ANY kind still in the file.
 * 4. The file itself has no matches left at all (renamed away, became
 *    `too_large`/binary, or just lost every match): the next file, in
 *    `orderedPaths` order, wrapping, that still has one.
 * 5. The whole column is empty: `null`.
 *
 * `orderedPaths` MUST contain `current.path` — for a file still in the
 * session's normal file list that's automatically true, but for one that
 * dropped out entirely (case 4, `current.path` no longer a real file) the
 * caller has to splice a placeholder in first (`lib/fileTree.ts`'s
 * `orderedPathsWithPlaceholder`, which `lib/useSearch.ts` uses) so this can
 * still find where it used to sit. If that contract is violated, this falls
 * back to the column's own first match rather than throwing.
 */
export function reattachCurrent(orderedPaths: string[], column: SearchColumn, current: MatchKey): MatchKey | null {
  if (column.matches.length === 0) return null;
  const exactIdx = indexOfMatch(column, current);
  if (exactIdx >= 0) return matchKey(column.matches[exactIdx]!);

  const sameFile = column.matches.filter((m) => m.path === current.path);
  if (sameFile.length > 0) {
    if (current.kind === 'line') {
      const sameFileLines = sameFile.filter((m): m is LineSearchMatch => m.kind === 'line');
      if (sameFileLines.length > 0) {
        if (sameFileLines[0]!.mode !== current.mode) return matchKey(sameFileLines[0]!);

        const wantSide = effectiveRawSide(current.side);
        const sameSide = sameFileLines.filter((m) => effectiveRawSide(m.side) === wantSide);
        const pool = sameSide.length > 0 ? sameSide : sameFileLines;
        return matchKey(current.mode === 'raw' ? nearestByLine(pool, current.line ?? 0) : nearestByRow(pool, current.row));
      }
      // No `'line'` match left in this file at all — fall through to the
      // generic same-kind-then-any-kind fallback below (a `'line'` current
      // with no `sameKind` pool simply skips straight to "any kind").
    }

    const sameKind = sameFile.filter((m) => m.kind === current.kind);
    const pool = sameKind.length > 0 ? sameKind : sameFile;
    return matchKey(nearestByRow(pool, current.row));
  }

  // The file is gone, or lost every match — walk `orderedPaths` from just
  // after `current.path`'s own position, wrapping, for the next one that
  // still has a match in `column`.
  const filePos = new Map<string, number>();
  orderedPaths.forEach((p, i) => filePos.set(p, i));
  const startIdx = filePos.get(current.path);
  if (startIdx === undefined) return matchKey(column.matches[0]!); // contract violation — see this function's own doc

  const firstByPath = new Map<string, SearchMatch>();
  for (const m of column.matches) {
    if (!firstByPath.has(m.path)) firstByPath.set(m.path, m);
  }
  for (let step = 1; step <= orderedPaths.length; step++) {
    const candidate = firstByPath.get(orderedPaths[(startIdx + step) % orderedPaths.length]!);
    if (candidate) return matchKey(candidate);
  }
  return matchKey(column.matches[0]!); // unreachable (column.matches is non-empty)
}

/**
 * The index `current` should be treated as pointing at within `column`,
 * reattaching it first (via {@link reattachCurrent}) if it's not EXACTLY
 * present anymore — the same fallback `lib/useSearch.ts`'s own reattach
 * EFFECT eventually applies and persists back to the store, computed here
 * synchronously instead. A caller can need the correct index in the SAME
 * tick a push landed, before that effect has had a chance to run at all —
 * a push refetches `/diffs` while the bar is open (`useSearch`'s own
 * `useAllDiffs` is enabled then), and pressing Enter again the instant
 * the fresh data lands can still race that effect's own commit; without
 * this, `indexOfMatch` alone would return `-1` for a `current` whose exact
 * position shifted under the push, which `stepMatch`/`firstMatchIndexFromOrigin`
 * both read as "nothing selected" and so jump to the very first/last match
 * in the whole diff instead of continuing from near where the reader
 * actually was. `-1` here means the same "nothing selected" outcome —
 * `current` is `null`, or even reattachment finds nothing left to land on
 * (the whole column emptied out).
 *
 * `orderedPaths` must already account for `current.path` possibly having
 * dropped out of the session's file list entirely — same contract
 * {@link reattachCurrent} itself documents (`lib/fileTree.ts`'s
 * `orderedPathsWithPlaceholder`).
 */
export function resolveCurrentIndex(orderedPaths: string[], column: SearchColumn, current: MatchKey | null): number {
  if (!current) return -1;
  const idx = indexOfMatch(column, current);
  if (idx >= 0) return idx;
  const reattached = reattachCurrent(orderedPaths, column, current);
  return reattached ? indexOfMatch(column, reattached) : -1;
}

// -- navigability (docs/design.md §20 "検索" "範囲": 今表示されていないものは飛ばす) --

/**
 * The "skip what isn't currently displayed" rule (renamed and widened from
 * 段階 2a's narrower "skip hidden matches" — 2026-09-25 review, #131):
 * `matches` (already in screen order) filtered down to the NAVIGABLE
 * subset — Enter/Shift+Enter/next/prev only ever land on one of these.
 * The rule is now uniform across every kind of "not currently shown"
 * (docs/design.md §20 "検索" "範囲"): a collapsed FILE or an `h`-hidden
 * declaration (段階 1's original rule) skip a match exactly the same way a
 * hunk gap/rendered run that isn't expanded, a declaration folded via
 * `declFolds`, a folded thread card, a collapsed tail block, or a closed
 * rendered popover now do — nothing is opened in place to make a match
 * reachable anymore, so `isLineDisplayed`/`isCommentDisplayed` below are
 * each the ONE decision that has to agree exactly with what a reader
 * actually sees (`lib/useSearch.ts` builds them off the same pure
 * display-item computations the components themselves render from —
 * `lib/hunks.ts`'s `computeDisplayItems`, `lib/renderedComments.ts`'s
 * `buildRenderedDisplayItems`).
 *
 * - `'fileName'`: navigable even in a COLLAPSED file (its header is still
 *   visible — "a3") — only `isFileHiddenByViewedOnly` (the `h` toggle)
 *   skips it, never `isFileCollapsedOrHidden`.
 * - `'line'`: skipped when its file is collapsed/`h`-hidden
 *   (`isFileCollapsedOrHidden`), otherwise decided by `isLineDisplayed`
 *   ("s1"/"s2"/"s3": a gap/run that isn't expanded, or a declaration/section
 *   that's folded — considering `declFolds`, unlike 段階 2a's
 *   `isRowDeclHidden`, which only ever checked `hideViewed`).
 * - `'comment'`: skipped outright while `hideComments` is on (every
 *   thread, regardless of placement — "b3", kept simple); otherwise skipped
 *   the same way a `'line'` match's file is (collapsed/`h`-hidden file);
 *   everything else (fold state, placement, an inline one's own row, a
 *   rendered inline one's popover) is `isCommentDisplayed`'s own job
 *   ("s4"/"s5"/"s6") — kept as ONE callback (rather than several smaller
 *   ones the way `'line'` gets just `isLineDisplayed`) since a comment's
 *   displayed-ness depends on strictly more than a row ever does (thread/tail
 *   fold state, and — rendered inline only — whether its popover happens to
 *   be open), which reads more clearly as a single per-match decision than
 *   several boolean callbacks re-combined here.
 * - `'peek'` (段階 2b, r5): skipped when its HOST file is collapsed/`h`-hidden
 *   (same `isFileCollapsedOrHidden` every other non-fileName kind uses),
 *   otherwise navigable exactly when its own ORIGIN row is currently
 *   displayed — the SAME `isLineDisplayed` test a `'line'` match's row gets,
 *   always with `mode: 'raw'` (a peek only ever exists in `SplitDiff`, never
 *   `RenderedDiff` — docs/design.md §10). This is also what keeps a peek's
 *   matches out of the navigable set the instant its origin row folds/hides
 *   out from under it, without this function needing to know anything about
 *   `depth`/the window at all — a chain that's been closed, or whose window
 *   slid past `depth`, simply never appears in `column.matches` to begin with
 *   (`lib/useSearch.ts` only ever builds matches for depths `>= firstVisible(chain)`
 *   of chains that are actually still open).
 * - Issue #229 (docs/design.md §2 "Unified 表示"): `isUnifiedLeftHidden`
 *   additionally skips a `'line'`/`'peek'` match with no line of its own in
 *   the Unified layout — a LEFT match on a `whitespace` row (drawn as its
 *   head line only). Always `false` in Split (the default, too). Kept apart
 *   from `isLineDisplayed`, which `isCommentDisplayed` shares: a whitespace
 *   row's LEFT thread is still shown.
 */
export function filterNavigable(
  matches: SearchMatch[],
  isFileCollapsedOrHidden: (path: string) => boolean,
  isFileHiddenByViewedOnly: (path: string) => boolean,
  isLineDisplayed: (path: string, mode: 'raw' | 'rendered', row: number, side?: 'left' | 'right' | 'both' | 'base' | 'head') => boolean,
  hideComments: boolean,
  isCommentDisplayed: (m: CommentSearchMatch) => boolean,
  isUnifiedLeftHidden: (m: LineSearchMatch | PeekSearchMatch) => boolean = () => false,
): SearchMatch[] {
  return matches.filter((m) =>
    isMatchNavigable(m, isFileCollapsedOrHidden, isFileHiddenByViewedOnly, isLineDisplayed, hideComments, isCommentDisplayed, isUnifiedLeftHidden),
  );
}

/** `filterNavigable`'s per-match decision (the doc above is the rule) — also
 * what `lib/useSearch.ts` hands `buildSearchColumn` as each file's
 * `isNavigable`, so the cap on the column (Issue #803) counts exactly the
 * matches `navColumn` will keep. One function for both, never two copies. */
export function isMatchNavigable(
  m: SearchMatch,
  isFileCollapsedOrHidden: (path: string) => boolean,
  isFileHiddenByViewedOnly: (path: string) => boolean,
  isLineDisplayed: (path: string, mode: 'raw' | 'rendered', row: number, side?: 'left' | 'right' | 'both' | 'base' | 'head') => boolean,
  hideComments: boolean,
  isCommentDisplayed: (m: CommentSearchMatch) => boolean,
  isUnifiedLeftHidden: (m: LineSearchMatch | PeekSearchMatch) => boolean = () => false,
): boolean {
  if (m.kind === 'fileName') return !isFileHiddenByViewedOnly(m.path);
  if (isFileCollapsedOrHidden(m.path)) return false;
  if (m.kind === 'comment') {
    if (hideComments) return false;
    return isCommentDisplayed(m);
  }
  if (isUnifiedLeftHidden(m)) return false;
  if (m.kind === 'peek') return isLineDisplayed(m.path, 'raw', m.row, m.side);
  return isLineDisplayed(m.path, m.mode, m.row, m.side);
}

/** Which mode (`'raw'`/`'rendered'`) a file is currently SEARCHED in — the
 * one decision `lib/useSearch.ts`'s column-building loop makes per file,
 * factored out so that loop's own two branches (raw vs. rendered row
 * scanning, and — 段階 2a — raw vs. rendered thread PLACEMENT) can't drift
 * from one another. Requires `hasRenderedDiff` (whether `/diffs` actually
 * returned a rendered payload for this path) on top of `isMarkdownPath`/
 * `globalRendered` because the caller is about to index into that payload
 * (`sfd.rendered!.rows`) — searching a rendered view that was never fetched
 * isn't just wrong, it's a null read. */
export function searchModeForFile(path: string, hasRenderedDiff: boolean, globalRendered: boolean): 'raw' | 'rendered' {
  return isMarkdownPath(path) && globalRendered && hasRenderedDiff ? 'rendered' : 'raw';
}

// -- highlighting Shiki tokens --------------------------------------------

/** One line's worth of search matches, already resolved to plain-text
 * offsets + a "is this the current one" flag — `SplitDiff.tsx`'s
 * `TokenizedText` and `ShikiCode`'s own `matches` prop (moved here from
 * `SplitDiff.tsx` once `ShikiCode` needed the same shape for a
 * rendered-mode code block's own search highlighting, and now also
 * `ThreadCard.tsx`'s own comment-body code segments, 段階 2a "b5"). A line
 * with at least one match routes through `lib/search.ts`'s `markTokens` and
 * renders `<mark>`s instead of its plain per-token `<span>`s. */
export type LineSearchMatches = Array<{ start: number; end: number; current: boolean; ref?: boolean; pending?: boolean }>;

export interface MarkedToken extends ShikiToken {
  /** `'ref'`: not a search hit but the call / use site a Calls / Usages peek was opened for
   * (`lib/refMarks.ts`; docs/design.md §10 / §12). `'pending'`: the identifier a click is waiting
   * on (`lib/usePendingMark.ts`; §10 "待っている間の印"). */
  mark: 'none' | 'match' | 'current' | 'ref' | 'pending';
}

function sliceToken(tok: ShikiToken, from: number, to: number, mark: MarkedToken['mark']): MarkedToken {
  return { content: tok.content.slice(from, to), color: tok.color, fontStyle: tok.fontStyle, mark };
}

/**
 * Splits `tokens` (one line's Shiki tokens, in column order — `lib/diffText.ts`)
 * at every match boundary in `matches` (offsets into the SAME line's plain
 * text the tokens were produced from), tagging each resulting piece `'none'`
 * / `'match'` / `'current'`. `matches` must be non-overlapping (true by
 * construction: matches of one regex scan never overlap) but need not be
 * sorted — this sorts its own copy. Works equally over Shiki tokens or a
 * single plain-text "token" (`[{ content: line }]`), so it also serves a
 * highlight-less plain display.
 */
export function markTokens(tokens: ShikiToken[], matches: LineSearchMatches): MarkedToken[] {
  const sorted = [...matches].sort((a, b) => a.start - b.start);
  const out: MarkedToken[] = [];
  let lineOffset = 0;
  let mi = 0;
  for (const tok of tokens) {
    const tokStart = lineOffset;
    const tokEnd = lineOffset + tok.content.length;
    if (tok.content.length === 0) {
      out.push(sliceToken(tok, 0, 0, 'none'));
      continue;
    }
    let cursor = tokStart;
    while (cursor < tokEnd) {
      while (mi < sorted.length && sorted[mi].end <= cursor) mi++;
      const m = mi < sorted.length ? sorted[mi] : undefined;
      if (!m || m.start >= tokEnd) {
        out.push(sliceToken(tok, cursor - tokStart, tokEnd - tokStart, 'none'));
        cursor = tokEnd;
        break;
      }
      if (m.start > cursor) {
        out.push(sliceToken(tok, cursor - tokStart, m.start - tokStart, 'none'));
        cursor = m.start;
        continue;
      }
      const segEnd = Math.min(tokEnd, m.end);
      out.push(sliceToken(tok, cursor - tokStart, segEnd - tokStart, m.pending ? 'pending' : m.ref ? 'ref' : m.current ? 'current' : 'match'));
      cursor = segEnd;
      if (segEnd >= m.end) mi++;
    }
    lineOffset = tokEnd;
  }
  return out;
}
