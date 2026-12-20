// Markdown's `#gh-dark-mode-only` / `#gh-light-mode-only` fragments
// (docs/design.md §7 "テーマ" → "Markdown の `#gh-dark-mode-only` /
// `#gh-light-mode-only`", #188): GitHub hides an element whose `href` ends
// with the mark that disagrees with the page's theme. serpiff gets the same
// result by REMOVING such elements from the block's HTML, using the app's own
// resolved `Theme` (the same single source of truth `colorSchemeMedia.ts`
// pins `<source media>` to). Not hidden by CSS: a hidden image would still be
// fetched, and the theme would be read in a second place.

import type { Theme } from './theme';

/** The part both marks share. A block without it can't contain either mark
 * (a mark is matched case-sensitively), so it is returned untouched without a
 * `<template>` parse. */
const MODE_ONLY_MARKER = '-mode-only';

/** The mark that disagrees with `theme`, i.e. the one whose elements go. */
function markToDrop(theme: Theme): string {
  return theme === 'light' ? '#gh-dark-mode-only' : '#gh-light-mode-only';
}

/**
 * Removes from `html` (already-sanitized Markdown block HTML) the elements
 * marked for the OTHER theme than `theme`:
 * - an `<a>` whose `href` ends with the mark (with its contents);
 * - an `<img>` whose `src` ends with the mark and which has no `<a>` and no
 *   `<picture>` ancestor (an image inside a link stays: GitHub's `<a href>`
 *   is then the link's target, which doesn't end with the mark; an image
 *   inside a `<picture>` stays too: GitHub doesn't wrap it, so it isn't
 *   hidden, and removing only the `<img>` would leave the `<picture>` empty).
 *
 * Search counts text through this too (`search.ts`'s `themedExtractHtmlText`,
 * `renderedMerge.ts`'s `unitTextIndex`), so its offsets match the drawn DOM.
 *
 * Matching is by attribute value (`getAttribute`), suffix only and
 * case-sensitive. `srcset` and `<source>` are not looked at.
 *
 * Parses through a detached `<template>` (a fragment parse, like
 * `dangerouslySetInnerHTML` — a `DOMParser` document parse would drop leading
 * whitespace and desync search offsets; see `pinColorSchemeMedia`). Returns
 * `html` itself when it has no `-mode-only` or nothing was removed.
 */
export function dropColorModeOnly(html: string, theme: Theme): string {
  if (!html.includes(MODE_ONLY_MARKER)) return html;

  const mark = markToDrop(theme);
  const template = document.createElement('template');
  template.innerHTML = html;
  let changed = false;
  // Anchors first: an image inside a dropped anchor goes with it, and the
  // images checked afterwards are only those still in the fragment.
  template.content.querySelectorAll('a[href]').forEach((el) => {
    if (el.getAttribute('href')?.endsWith(mark)) {
      el.remove();
      changed = true;
    }
  });
  template.content.querySelectorAll('img[src]').forEach((el) => {
    if (el.getAttribute('src')?.endsWith(mark) && !el.closest('a, picture')) {
      el.remove();
      changed = true;
    }
  });
  return changed ? template.innerHTML : html;
}
