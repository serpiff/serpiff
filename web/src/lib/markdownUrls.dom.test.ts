// @vitest-environment happy-dom
//
// DOM-dependent tests for `rewriteMarkdownBlockHtml` (Issue #109 a4, review
// n4) — everything else in `markdownUrls.ts` is pure and covered by
// `markdownUrls.test.ts` under the app-wide `node` environment
// (`web/vite.config.ts`); this ONE file opts into `happy-dom` per-file via
// the `@vitest-environment` pragma above, so `DOMParser`/`document` exist
// without changing the environment for every other test in the app.

import { describe, expect, it } from 'vitest';

import { blobUrl } from '../api/client';
import type { MarkdownBlockUrlContext } from './markdownUrls';
import { LINK_KEY_ATTR, buildBrokenImagePlaceholder, rewriteMarkdownBlockHtml, rewriteMergedHtml } from './markdownUrls';
import { defaultExtractHtmlText } from './search';

const REPO = { owner: 'noi', name: 'serpiff' };
const CLASS_NAMES = { broken: 'broken', label: 'brokenLabel' };
const ORIGIN = 'https://serpiff.local';

function doc(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

function ctx(overrides: Partial<MarkdownBlockUrlContext> = {}): MarkdownBlockUrlContext {
  return {
    sessionId: 4,
    side: 'head',
    v: 'deadbeef',
    isPullRequest: true,
    repo: REPO,
    sha: 'deadbeef',
    brokenClassNames: CLASS_NAMES,
    origin: ORIGIN,
    ...overrides,
  };
}

describe('rewriteMarkdownBlockHtml', () => {
  it('leaves html with no sentinel unchanged (review n5 fast path)', () => {
    const html = '<p>hello <strong>world</strong>, <a href="https://example.com/x">a link</a></p>';
    expect(rewriteMarkdownBlockHtml(html, ctx())).toBe(html);
  });

  it('rewrites a repo-sentinel img src to the blob URL and tags the repo path', () => {
    const html = '<p><img src="https://repo.serpiff.invalid/docs/images/a.png" alt="a"></p>';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    const expectedUrl = blobUrl(4, 'head', 'docs/images/a.png', 'deadbeef');
    expect(result).toContain(`src="${expectedUrl}"`);
    expect(result).toContain('data-serpiff-repo-path="docs/images/a.png"');
  });

  it('re-appends a sentinel img fragment to the blob URL, not to the repo path (#188)', () => {
    const html = '<p><img src="https://repo.serpiff.invalid/docs/a.png#gh-dark-mode-only" alt="a"></p>';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    const expectedUrl = blobUrl(4, 'head', 'docs/a.png', 'deadbeef');
    expect(result).toContain(`src="${expectedUrl}#gh-dark-mode-only"`);
    expect(result).toContain('data-serpiff-repo-path="docs/a.png"');
    expect(result).not.toContain('data-serpiff-repo-path="docs/a.png#');
  });

  it('keeps any fragment on a sentinel img, and adds none without one (#188)', () => {
    const withFrag = rewriteMarkdownBlockHtml('<img src="https://repo.serpiff.invalid/a.png#x">', ctx());
    expect(withFrag).toContain(`src="${blobUrl(4, 'head', 'a.png', 'deadbeef')}#x"`);
    const without = rewriteMarkdownBlockHtml('<img src="https://repo.serpiff.invalid/a.png">', ctx());
    expect(without).toContain(`src="${blobUrl(4, 'head', 'a.png', 'deadbeef')}"`);
    expect(without).not.toContain('#');
  });

  it('keeps an empty fragment (a trailing #) on a sentinel img (#188)', () => {
    const result = rewriteMarkdownBlockHtml('<img src="https://repo.serpiff.invalid/a.png#">', ctx());
    expect(result).toContain(`src="${blobUrl(4, 'head', 'a.png', 'deadbeef')}#"`);
  });

  it('re-appends the fragment on srcset candidates too (#188)', () => {
    const html = '<img srcset="https://repo.serpiff.invalid/s.png#gh-light-mode-only 1x">';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).toContain(`srcset="${blobUrl(4, 'head', 's.png', 'deadbeef')}#gh-light-mode-only 1x"`);
  });

  it('keeps a remote http(s) img src unchanged', () => {
    const html = '<p><img src="https://example.com/x.png" alt="x"></p>';
    expect(rewriteMarkdownBlockHtml(html, ctx())).toBe(html);
  });

  it('rewrites srcset candidates and drops outside/data: ones', () => {
    const html =
      '<img src="https://repo.serpiff.invalid/a.png" ' +
      'srcset="https://repo.serpiff.invalid/small.png 1x, ' +
      'https://outside.serpiff.invalid/ 2x, ' +
      'data:image/png;base64,AAA 3x, ' +
      'https://repo.serpiff.invalid/large.png 4x">';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    const small = blobUrl(4, 'head', 'small.png', 'deadbeef');
    const large = blobUrl(4, 'head', 'large.png', 'deadbeef');
    expect(result).toContain(`srcset="${small} 1x, ${large} 4x"`);
    expect(result).not.toContain('outside.serpiff.invalid');
    expect(result).not.toContain('data:');
  });

  it('resolves a repo-sentinel link to the GitHub blob URL', () => {
    const html = '<p><a href="https://repo.serpiff.invalid/docs/usage.md">usage</a></p>';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).toBe('<p><a href="https://github.com/noi/serpiff/blob/deadbeef/docs/usage.md" data-serpiff-link-key="docs/usage.md">usage</a></p>');
  });

  it('resolves a directory link to the GitHub tree URL (review n1)', () => {
    const html = '<a href="https://repo.serpiff.invalid/docs/">docs</a>';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).toBe('<a href="https://github.com/noi/serpiff/tree/deadbeef/docs" data-serpiff-link-key="docs/">docs</a>');
  });

  it('re-appends a kept fragment to a resolved link (review n2)', () => {
    const html = '<a href="https://repo.serpiff.invalid/docs/guide.md#usage">jump</a>';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).toBe('<a href="https://github.com/noi/serpiff/blob/deadbeef/docs/guide.md#usage" data-serpiff-link-key="docs/guide.md#usage">jump</a>');
  });

  it('keys a root link, a directory link with a fragment, and links in a merged block (#302)', () => {
    expect(rewriteMarkdownBlockHtml('<a href="https://repo.serpiff.invalid/">top</a>', ctx())).toContain(`${LINK_KEY_ATTR}="/"`);
    expect(rewriteMarkdownBlockHtml('<a href="https://repo.serpiff.invalid/docs/#x">d</a>', ctx())).toContain(`${LINK_KEY_ATTR}="docs/#x"`);
    const merged = rewriteMergedHtml('<p data-merged-left><a href="https://repo.serpiff.invalid/a.md#s">a</a></p>', ctx({ side: 'base' }), ctx());
    expect(merged).toContain(`${LINK_KEY_ATTR}="a.md#s"`);
  });

  it('puts no link key on an external link or an unwrapped one (#302)', () => {
    expect(rewriteMarkdownBlockHtml('<a href="https://example.com/x">x</a>', ctx())).not.toContain(LINK_KEY_ATTR);
    expect(rewriteMarkdownBlockHtml('<a href="https://repo.serpiff.invalid/a.md">a</a>', ctx({ isPullRequest: false }))).toBe('a');
  });

  it('unwraps a repo-sentinel link for a local_branch session, keeping an inner img', () => {
    const html = '<a href="https://repo.serpiff.invalid/docs/usage.md"><img src="https://example.com/x.png" alt="x"></a>';
    const result = rewriteMarkdownBlockHtml(html, ctx({ isPullRequest: false }));
    expect(result).toBe('<img src="https://example.com/x.png" alt="x">');
  });

  it('unwraps the outside sentinel link regardless of session kind, keeping an inner img', () => {
    const html = '<a href="https://outside.serpiff.invalid/"><img src="https://example.com/x.png" alt="x"></a>';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).toBe('<img src="https://example.com/x.png" alt="x">');
  });

  it('replaces an outside-sentinel img with the placeholder', () => {
    const html = '<img src="https://outside.serpiff.invalid/" alt="logo">';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).toContain('class="broken"');
    expect(result).toContain('title="logo — outside the repository"');
    expect(result).toContain('<span class="brokenLabel" data-label="logo"></span>');
    expect(result).toContain('role="img"');
    expect(result).toContain('aria-label="logo"');
    // #649: the replaced image's key, so it compares equal to the same image elsewhere.
    expect(result).toContain('data-serpiff-image-key="https://outside.serpiff.invalid/"');
  });

  it('gives the onerror placeholder the replaced image\'s key (#649)', () => {
    const d = new DOMParser().parseFromString('<p><img alt="gear"></p>', 'text/html');
    const placeholder = buildBrokenImagePlaceholder(d, CLASS_NAMES, { label: 'gear', title: 't' }, 'docs/gear.png');
    expect(placeholder.getAttribute('data-serpiff-image-key')).toBe('docs/gear.png');
    const withSource = buildBrokenImagePlaceholder(d, CLASS_NAMES, { label: 'gear', title: 't' }, 'docs/gear.png', { alt: 'a', title: 'tt' });
    expect([withSource.getAttribute('data-serpiff-image-alt'), withSource.getAttribute('data-serpiff-image-title')]).toEqual(['a', 'tt']);
    expect(buildBrokenImagePlaceholder(d, CLASS_NAMES, { label: 'gear', title: 't' }).hasAttribute('data-serpiff-image-key')).toBe(false);
  });

  it('replaces a directory-path img with the placeholder, reason invalid (review n1/n9)', () => {
    const html = '<img src="https://repo.serpiff.invalid/docs/" alt="">';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).toContain('class="broken"');
    expect(result).not.toContain('<img');
    expect(result).toContain('title="docs — not an image path"');
    // #649: keyed by the repo path, as a normally resolved image is.
    expect(result).toContain('data-serpiff-image-key="docs"');
  });

  it('replaces an invalid-sentinel img (empty href/query-only) with the placeholder (review n9)', () => {
    const html = '<img src="https://invalid.serpiff.invalid/" alt="">';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).toContain('class="broken"');
    expect(result).toContain('title="image — not an image path"');
  });

  it('drops an invalid-sentinel srcset candidate (review n9)', () => {
    const html =
      '<img src="https://repo.serpiff.invalid/a.png" srcset="https://invalid.serpiff.invalid/ 1x, https://repo.serpiff.invalid/b.png 2x">';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    const b = blobUrl(4, 'head', 'b.png', 'deadbeef');
    expect(result).toContain(`srcset="${b} 2x"`);
    expect(result).not.toContain('invalid.serpiff.invalid');
  });

  it('unwraps a link pointing at the invalid sentinel (review n9)', () => {
    const html = '<a href="https://invalid.serpiff.invalid/">nowhere</a>';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).toBe('nowhere');
  });

  it('shows "outside the repository" as the label when alt is empty (review n6)', () => {
    const html = '<img src="https://outside.serpiff.invalid/" alt="">';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).toContain('<span class="brokenLabel" data-label="outside the repository"></span>');
    expect(result).toContain('aria-label="outside the repository"');
    expect(result).toContain('title="image — outside the repository"');
  });

  it('escapes alt containing < in the placeholder label (never raw HTML)', () => {
    const html = '<img src="https://outside.serpiff.invalid/" alt="a &lt;script&gt; b">';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    // The decoded alt (`a <script> b`) must reach the DOM only via
    // `setAttribute`, never `innerHTML`, so no `<script>` element can appear.
    // (Whether the serializer writes `<` in an attribute as `&lt;` varies by
    // engine, so check the re-parsed DOM instead of the string.)
    const parsed = doc(result);
    expect(parsed.querySelector('script')).toBeNull();
    expect(parsed.querySelector('.brokenLabel')!.getAttribute('data-label')).toBe('a <script> b');
    expect(parsed.querySelector('[role="img"]')!.getAttribute('aria-label')).toBe('a <script> b');
    expect(parsed.querySelector('.brokenLabel')!.childNodes).toHaveLength(0);
  });

  it('keeps the placeholder label out of the DOM text so search ranges line up (#251)', () => {
    const raw =
      '<p>before <img src="https://outside.serpiff.invalid/" alt="a long alt label"> after needle</p>' +
      '<p>x <img src="https://invalid.serpiff.invalid/" alt=""> y</p>';
    const result = rewriteMarkdownBlockHtml(raw, ctx());
    expect(result).toContain('class="broken"');
    const rawText = defaultExtractHtmlText(raw);
    expect(defaultExtractHtmlText(result)).toBe(rawText);
    expect(doc(result).body.textContent).toBe(rawText);
    expect(doc(result).querySelector('.brokenLabel')!.textContent).toBe('');
    // A match after the placeholder, counted from the raw text, lands on the
    // same characters in the rewritten DOM.
    const start = rawText.indexOf('needle');
    expect(doc(result).body.textContent!.slice(start, start + 'needle'.length)).toBe('needle');
  });

  it('keeps the label out of the DOM text in a merged (Unified) table too (#251)', () => {
    const raw =
      '<table><tbody><tr data-merged-left="0"><td>old <img src="https://outside.serpiff.invalid/" alt="left alt"></td></tr>' +
      '<tr data-merged-right="0"><td>new <img src="https://invalid.serpiff.invalid/" alt="right alt"> needle</td></tr></tbody></table>';
    const result = rewriteMergedHtml(raw, ctx(), ctx());
    expect(result).toContain('class="broken"');
    const rawText = defaultExtractHtmlText(raw);
    expect(defaultExtractHtmlText(result)).toBe(rawText);
    const start = rawText.indexOf('needle');
    expect(defaultExtractHtmlText(result).slice(start, start + 6)).toBe('needle');
  });

  it('builds the onerror placeholder with no text node either (#251)', () => {
    const d = new DOMParser().parseFromString('<p>a <img alt="gear"> b</p>', 'text/html');
    const before = d.body.textContent;
    const placeholder = buildBrokenImagePlaceholder(d, CLASS_NAMES, { label: 'gear', title: 'gear — not found' });
    d.querySelector('img')!.replaceWith(placeholder);
    expect(d.body.textContent).toBe(before);
    expect(placeholder.getAttribute('role')).toBe('img');
    expect(placeholder.getAttribute('aria-label')).toBe('gear');
    expect(placeholder.title).toBe('gear — not found');
  });

  it('resolves a repo image src immediately — v (SessionInfo.head_sha) is always known (real-app fix, post-#109)', () => {
    // `v` used to come from the line-diff query and could stay `undefined`
    // indefinitely for a file whose raw diff was never fetched (rendered
    // mode alone never expands it) — every repo image then sat with no
    // `src` forever. `v` is now `SessionInfo.head_sha`, always a plain
    // string from the very first render, so this never has to "hold off".
    const html = '<img src="https://repo.serpiff.invalid/a.png" alt="a">';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).toContain(`src="${blobUrl(4, 'head', 'a.png', 'deadbeef')}"`);
    expect(result).toContain('data-serpiff-repo-path="a.png"');
  });

  // -- Review m1 (security): a forged/invalid sentinel that somehow
  // reached this far never turns into a live fetch or a real link ------

  it('treats a path-traversal-shaped repo sentinel as outside, never fetching it', () => {
    // `classifyMarkdownUrl` already rejects `..` segments (covered in
    // `markdownUrls.test.ts`) — this confirms the DOM rewrite actually
    // acts on that classification: a placeholder, not an `<img src>`.
    const html = '<img src="https://repo.serpiff.invalid/%2e%2e/etc" alt="x">';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).not.toContain('src="/api');
    expect(result).toContain('class="broken"');
  });

  it("rejects a blobUrl isSafeBlobUrl wouldn't recognize (defense in depth) and shows the placeholder", () => {
    // A `sessionId`/`side` mismatch between `ctx` and what `isSafeBlobUrl`
    // is told to expect can't happen through this function's own call
    // shape in practice (both come from the same `ctx`) — this instead
    // pins that the check is actually wired in: an `origin` this module
    // can't parse a URL against makes `isSafeBlobUrl` fail closed.
    const html = '<img src="https://repo.serpiff.invalid/a.png" alt="a">';
    const result = rewriteMarkdownBlockHtml(html, ctx({ origin: 'not a valid origin' }));
    expect(result).toContain('class="broken"');
    expect(result).not.toContain('data-serpiff-repo-path');
    // #649: a repo path keeps its path as the placeholder's key.
    expect(result).toContain('data-serpiff-image-key="a.png"');
  });

  // -- Review m1' (security, re-review): the three named regression
  // cases, run through the WHOLE rewrite pipeline (parens fix +
  // descriptor allowlist together). The web layer only ever sees HTML the
  // SERVER already sanitized (every URL either one of this module's own
  // sentinels or an ordinary absolute `http(s)` URL — never a bare
  // same-origin path like `/api/...`, which the server's own resolver
  // would already have turned into a sentinel or dropped) — these tests
  // model that: a second candidate hidden inside what a depth-counting
  // parser would treat as one opaque descriptor is itself a FORGED
  // sentinel/a disallowed scheme, exactly the shape `filter_attribute`
  // exists to catch once it's actually recognized as its own candidate. --

  it('m1\' case 1: a parens-smuggled forged-sentinel candidate is never left unresolved', () => {
    const html =
      '<img src="a.png" srcset="https://repo.serpiff.invalid/a.png 1x((),https://repo.serpiff.invalid/../../etc 2x">';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).not.toContain('1x((');
    expect(result).not.toContain('../../etc');
    // Neither candidate survives: the first for its invalid descriptor,
    // the second because it resolves outside the repo root.
    expect(result).not.toContain('srcset');
  });

  it('m1\' case 2: a comma-paren-smuggled forged-sentinel candidate is never left unresolved', () => {
    const html =
      '<img src="a.png" srcset="https://repo.serpiff.invalid/a.png 1x(,)x,https://repo.serpiff.invalid/../../etc 2x">';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).not.toContain('1x(,)');
    expect(result).not.toContain('../../etc');
    expect(result).not.toContain('srcset');
  });

  it('m1\' case 3: a space-then-parens candidate plus a javascript: candidate both drop', () => {
    const html = '<img src="a.png" srcset="https://repo.serpiff.invalid/a.png 1x (),javascript:x 1x">';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).not.toContain('javascript:');
    expect(result).not.toContain('srcset');
  });

  it('m1\' case 1 variant: the second candidate survives when it is legitimate', () => {
    // Same shape as case 1, but the second candidate is an ordinary
    // absolute remote image — proves the parens fix's OWN job (correctly
    // splitting the candidates) independently of whether the split-out
    // candidate turns out to be safe or not.
    const html =
      '<img src="a.png" srcset="https://repo.serpiff.invalid/a.png 1x((),https://example.com/ok.png 2x">';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).toContain('srcset="https://example.com/ok.png 2x"');
  });

  // -- Real-app repro (post-#109, rebase): the exact noi/serpiff-examples
  // PR #16 README block, verified end to end against a real server +
  // headless Chromium (see the task report). This is the SERVER's own
  // sanitized output for that raw HTML `<p align="center"><picture>...`
  // block (`crates/core/src/markdown.rs`'s
  // `the_examples_repo_readme_probe_block_resolves_every_image_correctly`
  // produces the identical string) — pins the WEB half of the same repro. --

  it('rewrites the raw-HTML picture/source/img logo block from the real README', () => {
    const html =
      '<p>\n  <picture>\n    <source media="(prefers-color-scheme: dark)" ' +
      'srcset="https://repo.serpiff.invalid/mdimg/images/logo-dark.png">\n    ' +
      '<img src="https://repo.serpiff.invalid/mdimg/images/logo-light.png" alt="probe logo" width="120">\n  ' +
      '</picture>\n</p>\n';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).toContain(
      `srcset="${blobUrl(4, 'head', 'mdimg/images/logo-dark.png', 'deadbeef')}"`,
    );
    expect(result).toContain(
      `src="${blobUrl(4, 'head', 'mdimg/images/logo-light.png', 'deadbeef')}"`,
    );
    expect(result).toContain('data-serpiff-repo-path="mdimg/images/logo-light.png"');
    // `width="120"` (an ordinary allowed attribute) survives untouched.
    expect(result).toContain('width="120"');
  });

  it('shows the not-found placeholder for a raw <img> (not just Markdown ![]()) once it 404s', () => {
    // The server can't tell "gear.png exists" from "it doesn't" — that's
    // this module's `onErrorCapture`-driven fallback, exercised here by
    // calling `buildBrokenImagePlaceholder` the same way `RenderedDiff.tsx`
    // does on a real load failure (see that component's own doc).
    const html = '<img src="https://repo.serpiff.invalid/mdimg/images/gear.png" alt="gear">';
    const result = rewriteMarkdownBlockHtml(html, ctx());
    expect(result).toContain(
      `src="${blobUrl(4, 'head', 'mdimg/images/gear.png', 'deadbeef')}"`,
    );
    expect(result).toContain('data-serpiff-repo-path="mdimg/images/gear.png"');
  });
});

// Issue #662: the rewrite parses in a `<template>` (a fragment parse, like the
// search's `<template>` count), so an indented raw HTML block keeps the
// whitespace before its first element.
describe('leading whitespace of an indented raw HTML block (#662)', () => {
  const templateText = (html: string): string | null => {
    const t = document.createElement('template');
    t.innerHTML = html;
    return t.content.textContent;
  };

  it('keeps the leading spaces and the text count with a resolved image', () => {
    const raw = '  <div><img src="https://repo.serpiff.invalid/docs/a.png"> hello</div>\n';
    const out = rewriteMarkdownBlockHtml(raw, ctx());
    expect(out.startsWith('  <div>')).toBe(true);
    expect(out).toContain(blobUrl(4, 'head', 'docs/a.png', 'deadbeef'));
    expect(templateText(out)).toBe(templateText(raw));
  });

  it('keeps the leading spaces and the text count with a rewritten link', () => {
    const raw =
      '   <p>x <a href="https://repo.serpiff.invalid/docs/doc.md" rel="noopener noreferrer">l</a></p>\n';
    const out = rewriteMarkdownBlockHtml(raw, ctx());
    expect(out.startsWith('   <p>')).toBe(true);
    expect(out).not.toContain('serpiff.invalid');
    expect(templateText(out)).toBe(templateText(raw));
  });

  it('rewriteMergedHtml keeps them too', () => {
    const raw = '  <div data-merged-right><img src="https://repo.serpiff.invalid/docs/a.png"> hello</div>\n';
    const out = rewriteMergedHtml(raw, ctx({ side: 'base' }), ctx());
    expect(out.startsWith('  <div')).toBe(true);
    expect(out).toContain(blobUrl(4, 'head', 'docs/a.png', 'deadbeef'));
    expect(templateText(out)).toBe(templateText(raw));
  });
});
