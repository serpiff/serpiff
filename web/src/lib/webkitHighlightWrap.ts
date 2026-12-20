// WebKit (Safari, Tauri's WKWebView) paints no `::highlight()` on the text
// that sits directly inside an element which also has a block-level child
// (docs/design.md §19 "語単位の差分" "WebKit の匿名ブロック", Issue #648):
// that text is laid out in an anonymous block, and WebKit looks the
// highlight pseudo-element's style up on the anonymous parent, finding none
// (the same mechanism as WebKit Bug 209822 for `::selection`). A list item
// with a nested list is the typical case — only the text inside its
// `<code>`s was painted. Chromium paints it. Wrapping such text in a plain
// `<span>` gives it an inline box of its own, which WebKit does paint.
//
// Done on the HTML the web layer draws, never on the server's: in
// `Markdown.tsx`'s `HtmlSegment`, the one place every `<Markdown>` caller's
// `html` segment passes through, after `pinColorSchemeMedia` (and, for a
// rendered diff block, after the URL rewrite and the merge; Issue #661). The
// number, order and content of the text nodes stay the same, so search
// offsets (`unitTextIndex`; a comment body's `searchCommentSegments` offsets,
// resolved by `collectTextNodes`) and a unit's own text (`ownTextNodes`) are
// unchanged. Needs a real DOM — covered by `webkitHighlightWrap.dom.test.ts`.
//
// The HTML is parsed through a detached `<template>` (an inert fragment
// parse), the way `lib/search.ts`'s `defaultExtractHtmlText` and
// `lib/renderedMerge.ts`'s `unitTextIndex` count text nodes — not
// `DOMParser`, whose whole-document parse drops the whitespace before the
// first element (a raw HTML block indented 1-3 columns) and so would lose a
// text node those two count.

import { STRUCTURAL } from './renderedMerge';

/** Tags that make an element's direct text an anonymous block when they are
 * its children: the block-level tags `crates/core/src/markdown.rs`'s
 * sanitizer (ammonia's default list + `details`/`summary`) can let through. */
const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'CAPTION', 'CENTER', 'DD', 'DETAILS', 'DIV', 'DL', 'DT',
  'FIGCAPTION', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HGROUP', 'HR', 'LI', 'NAV',
  'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY', 'TFOOT', 'THEAD', 'TR', 'UL',
]);

/** Elements whose direct text is never wrapped: the structural ones (their
 * text is the whitespace between rows/items, and `renderedMerge.ts`'s
 * `ownerUnit` would hand a wrapped stray text to the outer item), and a raw
 * HTML `<pre>` (Markdown's own code blocks are `<pre><code>`, with no text
 * directly in the `<pre>`; a raw one's direct text is whitespace-significant and
 * is left alone). Text at the top level (the `.html` root) is not wrapped
 * either: only text inside an element is. */
const SKIP_PARENTS = new Set([...STRUCTURAL, 'PRE']);

/** Block tags that can be the PARENT of another block (so they are what the
 * pre-check counts). `li` `tr` `thead` `tbody` `tfoot` `caption` are left out
 * — they sit in a `ul`/`ol`/`table`, so a flat list or table is not parsed
 * at all. No false negative: an `li` with a block child has that child's tag
 * counted AND its `ul`/`ol` counted (2); a block in a table cell has the
 * `table` and the block (2). A bare `li`/`tr` fragment from a raw HTML block
 * is handled by `BARE_STRUCTURAL_START_RE`. The one remaining gap is a raw
 * HTML `li` outside any `ul`/`ol` as the child of a lone counted block
 * (`<div>lead<li>x</li></div>`) — not something Markdown produces; ignored.
 *
 * Written with a rendered diff's one-block HTML in mind. A comment body, a
 * hover's doc or a PR description is ONE `html` segment for the whole
 * document, so two `<p>`s are enough to enter the parse. That is accepted:
 * `Markdown.tsx`'s `useMemo` runs this once per `[html, theme]`. */
const BLOCK_START_RE =
  /<(?:address|article|aside|blockquote|center|dd|details|div|dl|dt|figcaption|figure|footer|h[1-6]|header|hgroup|hr|nav|ol|p|pre|section|summary|table|ul)\b/gi;

/** A fragment that starts with an item/row without its list/table. */
const BARE_STRUCTURAL_START_RE = /^\s*<(?:li|tr|thead|tbody|tfoot|caption)\b/i;

function needsParse(html: string): boolean {
  if (BARE_STRUCTURAL_START_RE.test(html)) return true;
  let n = 0;
  for (const _ of html.matchAll(BLOCK_START_RE)) if (++n >= 2) return true;
  return false;
}

/**
 * `html` with every non-blank text node directly inside an element that has
 * a block-level child wrapped in an attribute-less `<span>` (the file's
 * header says why). Returns `html` itself when there is nothing to wrap, so
 * an untouched block keeps the server's exact serialization.
 */
export function wrapBlockParentText(html: string): string {
  if (!needsParse(html)) return html;

  const template = document.createElement('template');
  template.innerHTML = html;
  const doc = template.content.ownerDocument;
  let wrapped = false;
  for (const el of Array.from(template.content.querySelectorAll('*'))) {
    if (SKIP_PARENTS.has(el.tagName)) continue;
    if (!Array.from(el.children).some((c) => BLOCK_TAGS.has(c.tagName))) continue;
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType !== Node.TEXT_NODE || !/\S/.test(node.nodeValue ?? '')) continue;
      const span = doc.createElement('span');
      el.replaceChild(span, node);
      span.appendChild(node);
      wrapped = true;
    }
  }
  return wrapped ? template.innerHTML : html;
}
