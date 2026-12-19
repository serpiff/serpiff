// @vitest-environment happy-dom
//
// DOM-dependent tests for `pinColorSchemeMedia` (docs/design.md §7 "テーマ"
// → "Markdown の `<picture><source media>`", #158) — the query-rewrite
// logic itself is pure and covered by `colorSchemeMedia.test.ts` under the
// app-wide `node` environment (`web/vite.config.ts`); this file opts into
// `happy-dom` per-file via the `@vitest-environment` pragma above, the
// same split `markdownUrls.ts`/`markdownUrls.dom.test.ts` use.

import { describe, expect, it } from 'vitest';

import { pinColorSchemeMedia } from './colorSchemeMedia';

describe('pinColorSchemeMedia', () => {
  it('leaves html with no prefers-color-scheme mention unchanged (fast path, no <template> parse)', () => {
    const html = '<p>hello <strong>world</strong></p>';
    expect(pinColorSchemeMedia(html, 'dark')).toBe(html);
  });

  it('preserves leading whitespace, unlike a DOMParser document parse would (review c5)', () => {
    // A `DOMParser().parseFromString(html, 'text/html')` DOCUMENT parse
    // drops text before the first tag; the `<template>`-based FRAGMENT
    // parse this module actually uses (same as `dangerouslySetInnerHTML`
    // itself, and `lib/search.ts`'s `defaultExtractHtmlText`) does not —
    // this pins that down so the two never desync on a block's own search
    // offsets.
    const html = '\n\n<source media="(prefers-color-scheme: dark)" srcset="x.png">';
    const result = pinColorSchemeMedia(html, 'dark');
    expect(result.startsWith('\n\n')).toBe(true);
    expect(result).toContain('media="all"');
  });

  it('pins the picture/source logo block from a real README to the given theme', () => {
    const html =
      '<p>\n  <picture>\n    <source media="(prefers-color-scheme: dark)" ' +
      'srcset="logo-dark.png">\n    <img src="logo-light.png" alt="logo" width="120">\n  </picture>\n</p>\n';
    const dark = pinColorSchemeMedia(html, 'dark');
    expect(dark).toContain('media="all"');
    expect(dark).toContain('srcset="logo-dark.png"');
    expect(dark).toContain('src="logo-light.png"');
    expect(dark).toContain('width="120"'); // ordinary attributes survive untouched

    const light = pinColorSchemeMedia(html, 'light');
    expect(light).toContain('media="not all"');
  });

  it('pins multiple <source> elements independently', () => {
    const html =
      '<picture>' +
      '<source media="(prefers-color-scheme: dark)" srcset="dark.png">' +
      '<source media="(prefers-color-scheme: light)" srcset="light.png">' +
      '<img src="fallback.png" alt="">' +
      '</picture>';
    const result = pinColorSchemeMedia(html, 'dark');
    expect(result).toContain('<source media="all" srcset="dark.png">');
    expect(result).toContain('<source media="not all" srcset="light.png">');
  });

  it('leaves a "not" query on a <source> untouched, following the OS/webview instead', () => {
    const html = '<source media="not screen and (prefers-color-scheme: dark)" srcset="x.png">';
    const result = pinColorSchemeMedia(html, 'light');
    expect(result).toContain('media="not screen and (prefers-color-scheme: dark)"');
  });

  it('leaves an "or" query on a <source> untouched, following the OS/webview instead (review c8)', () => {
    // The earlier version of this test was named for "not"/"or" but only
    // ever exercised "not" — this actually exercises "or".
    const html = '<source media="(prefers-color-scheme: dark) or (min-width: 600px)" srcset="x.png">';
    const result = pinColorSchemeMedia(html, 'light');
    expect(result).toContain('media="(prefers-color-scheme: dark) or (min-width: 600px)"');
  });

  it('leaves body text mentioning prefers-color-scheme unchanged, case included', () => {
    const html = '<p>Uses <code>(prefers-color-scheme: dark)</code> and <code>PREFERS-COLOR-SCHEME</code>.</p>';
    expect(pinColorSchemeMedia(html, 'dark')).toBe(html);
  });

  it('leaves a media attribute on a non-<source> element untouched', () => {
    const html = '<div media="(prefers-color-scheme: dark)">not a real media attribute here</div>';
    expect(pinColorSchemeMedia(html, 'light')).toBe(html);
  });

  it('returns the original string, not a re-serialized one, when nothing actually changes', () => {
    // The marker text is present (so a `<template>` parse pass does run),
    // but the one `<source media>` present doesn't mention
    // prefers-color-scheme at all — pinning must still be a true no-op,
    // not just an attribute-for-attribute-equal re-serialization.
    const html = '<p>see (prefers-color-scheme: dark)</p><source media="(min-width: 600px)" srcset="x.png">';
    expect(pinColorSchemeMedia(html, 'dark')).toBe(html);
  });
});
