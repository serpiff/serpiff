// How a bundled Markdown text (the repository's `legal/*.md`, `CHANGELOG*.md`; not user input, so
// not sanitized) is shown in the window: drawn with `marked` into `Markdown.module.css`'s `.html`,
// with only http(s) links left, which go to the system browser. Shared by the consent screen
// (docs/design.md §22) and the what's-new dialog (§17 「更新の後の変更点の表示」).

import { followExternalLink } from './externalLinkClick';

/**
 * Leaves only http(s) links as links. The window cannot open anything else (the app refuses other
 * schemes in the window, a browser would leave the page), so a `mailto:` or `#` link is its text.
 */
export function linksOnlyForWeb(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const a of doc.querySelectorAll('a')) {
    if (/^https?:/i.test(a.getAttribute('href') ?? '')) continue;
    a.replaceWith(...a.childNodes);
  }
  return doc.body.innerHTML;
}

/**
 * The click / middle-click handler for such a text: a link must not navigate this window (the
 * app's main window), so it goes to the system browser. A middle click is handled like
 * `Markdown.tsx`: it would otherwise open a new window.
 */
export function followBundledLinkClick(e: React.MouseEvent) {
  if (e.defaultPrevented || (e.type === 'click' ? e.button !== 0 : e.button !== 1)) return;
  if (!(e.target instanceof Element)) return;
  const anchor = e.target.closest('a');
  if (anchor === null) return;
  e.preventDefault();
  const href = anchor.getAttribute('href');
  if (href !== null && /^https?:/i.test(href)) followExternalLink(href);
}
