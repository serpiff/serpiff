import { describe, expect, it } from 'vitest';

import {
  brokenImageInfo,
  classifyMarkdownUrl,
  hasRepoRelativeImage,
  isSafeBlobUrl,
  isValidSrcsetDescriptor,
  parseSrcset,
  resolveMarkdownLinkHref,
  rewriteSrcset,
} from './markdownUrls';

describe('classifyMarkdownUrl', () => {
  it('decodes a repo-sentinel URL back into its repo-relative path', () => {
    expect(classifyMarkdownUrl('https://repo.serpiff.invalid/docs/images/a.png')).toEqual({
      kind: 'repo',
      path: 'docs/images/a.png',
      isDir: false,
      fragment: null,
    });
  });

  it('decodes each percent-encoded segment (spaces, a percent-encoded #, non-ASCII)', () => {
    // `%23` is the ENCODED form of `#` — it must decode to a literal `#`
    // inside the path segment, distinct from a RAW `#` in the URL (which
    // `classifyMarkdownUrl` instead treats as the fragment separator — see
    // the "splits off a trailing fragment" test below).
    expect(classifyMarkdownUrl('https://repo.serpiff.invalid/a%20b/c%23d.png')).toEqual({
      kind: 'repo',
      path: 'a b/c#d.png',
      isDir: false,
      fragment: null,
    });
    expect(classifyMarkdownUrl('https://repo.serpiff.invalid/%E7%94%BB%E5%83%8F/x.svg')).toEqual({
      kind: 'repo',
      path: '画像/x.svg',
      isDir: false,
      fragment: null,
    });
  });

  it('recognizes the outside sentinel', () => {
    expect(classifyMarkdownUrl('https://outside.serpiff.invalid/')).toEqual({ kind: 'outside' });
  });

  it('treats a remote http(s) URL as other, unchanged', () => {
    expect(classifyMarkdownUrl('https://example.com/x.png')).toEqual({ kind: 'other' });
    expect(classifyMarkdownUrl('http://example.com/x.png')).toEqual({ kind: 'other' });
  });

  it('falls back to outside (never other) on a malformed percent-encoding', () => {
    // A literal, hand-written sentinel with a truncated escape — the
    // server itself never produces this; defensive only (review m1).
    expect(classifyMarkdownUrl('https://repo.serpiff.invalid/a%')).toEqual({ kind: 'outside' });
  });

  // -- Review n1: directories and the repo root ------------------------

  it('marks a trailing slash as a directory and strips it from path', () => {
    expect(classifyMarkdownUrl('https://repo.serpiff.invalid/docs/')).toEqual({
      kind: 'repo',
      path: 'docs',
      isDir: true,
      fragment: null,
    });
  });

  it('treats the bare prefix (nothing after it) as the root directory', () => {
    expect(classifyMarkdownUrl('https://repo.serpiff.invalid/')).toEqual({
      kind: 'repo',
      path: '',
      isDir: true,
      fragment: null,
    });
  });

  // -- Review n2: fragment ----------------------------------------------

  it('splits off a trailing fragment, keeping the leading #', () => {
    expect(classifyMarkdownUrl('https://repo.serpiff.invalid/docs/guide.md#usage')).toEqual({
      kind: 'repo',
      path: 'docs/guide.md',
      isDir: false,
      fragment: '#usage',
    });
  });

  it('keeps a fragment on a directory sentinel too', () => {
    expect(classifyMarkdownUrl('https://repo.serpiff.invalid/docs/#top')).toEqual({
      kind: 'repo',
      path: 'docs',
      isDir: true,
      fragment: '#top',
    });
  });

  // -- Review m1 (security): forged sentinels ---------------------------

  it('rejects a decoded path containing a literal dot-dot segment', () => {
    // `%2e%2e` decoded — must not be treated as a legitimate segment even
    // though the RAW (still-encoded) segment looked fine.
    expect(classifyMarkdownUrl('https://repo.serpiff.invalid/%2e%2e/etc')).toEqual({ kind: 'outside' });
  });

  it('rejects a decoded slash smuggled in via %2F', () => {
    // One RAW segment ("a%2Fb") that decodes to "a/b" — the decoded `/`
    // must not be treated as a real path separator serpiff itself put
    // there (review n8).
    expect(classifyMarkdownUrl('https://repo.serpiff.invalid/a%2Fb')).toEqual({ kind: 'outside' });
  });

  it('rejects an empty interior segment', () => {
    expect(classifyMarkdownUrl('https://repo.serpiff.invalid/a//b')).toEqual({ kind: 'outside' });
  });

  // -- Review n9: the invalid sentinel -----------------------------------

  it('recognizes the invalid sentinel', () => {
    expect(classifyMarkdownUrl('https://invalid.serpiff.invalid/')).toEqual({ kind: 'invalid' });
  });
});

describe('isSafeBlobUrl', () => {
  const origin = 'https://serpiff.local';

  it('accepts a well-formed blob URL for this session/side', () => {
    expect(isSafeBlobUrl('/api/sessions/4/blob/head/docs%2Fx.png?v=abc', origin, 4, 'head')).toBe(true);
  });

  it('judges only the path, so a fragment-carrying blob URL passes (insurance should the fragment be attached before the check; #188), yet a wrong route still fails', () => {
    expect(isSafeBlobUrl('/api/sessions/4/blob/head/x.png?v=abc#gh-dark-mode-only', origin, 4, 'head')).toBe(true);
    expect(isSafeBlobUrl('/api/sessions/4/blob/base/x.png#gh-dark-mode-only', origin, 4, 'head')).toBe(false);
  });

  it('accepts a commit blob URL only for that commit and for the commit routes', () => {
    const sha = 'a'.repeat(40);
    expect(isSafeBlobUrl(`/api/sessions/4/commits/${sha}/blob/commit/x.png`, origin, 4, 'head', sha)).toBe(true);
    expect(isSafeBlobUrl(`/api/sessions/4/commits/${sha}/blob/parent/x.png`, origin, 4, 'base', sha)).toBe(true);
    expect(isSafeBlobUrl(`/api/sessions/4/commits/${sha}/blob/parent/x.png`, origin, 4, 'head', sha)).toBe(false);
    expect(isSafeBlobUrl('/api/sessions/4/blob/head/x.png', origin, 4, 'head', sha)).toBe(false);
    expect(isSafeBlobUrl(`/api/sessions/4/commits/${'b'.repeat(40)}/blob/commit/x.png`, origin, 4, 'head', sha)).toBe(false);
  });

  it('rejects a different session id', () => {
    expect(isSafeBlobUrl('/api/sessions/4/blob/head/x.png', origin, 5, 'head')).toBe(false);
  });

  it('rejects a different side', () => {
    expect(isSafeBlobUrl('/api/sessions/4/blob/head/x.png', origin, 4, 'base')).toBe(false);
  });

  it('rejects a path escaping the blob route via dot segments once normalized', () => {
    // What a forged sentinel (review m1) would produce if it ever reached
    // this far — the browser's own `URL` parser collapses `..` the same
    // way a real navigation would, landing outside `/api/sessions/{id}/blob/{side}/`.
    expect(isSafeBlobUrl('/api/sessions/4/blob/head/../../../api/sessions/1/events', origin, 4, 'head')).toBe(
      false,
    );
  });

  it('rejects an unparseable URL', () => {
    expect(isSafeBlobUrl('http://[::1', origin, 4, 'head')).toBe(false);
  });
});

describe('resolveMarkdownLinkHref', () => {
  const repo = { owner: 'noi', name: 'serpiff' };

  it('builds a GitHub blob URL for a repo file path in a pull_request session', () => {
    expect(
      resolveMarkdownLinkHref(
        { kind: 'repo', path: 'docs/usage.md', isDir: false, fragment: null },
        { isPullRequest: true, repo, sha: 'abc' },
      ),
    ).toBe('https://github.com/noi/serpiff/blob/abc/docs/usage.md');
  });

  it('builds a GitHub tree URL for a directory path (review n1)', () => {
    expect(
      resolveMarkdownLinkHref(
        { kind: 'repo', path: 'docs', isDir: true, fragment: null },
        { isPullRequest: true, repo, sha: 'abc' },
      ),
    ).toBe('https://github.com/noi/serpiff/tree/abc/docs');
  });

  it('re-appends the fragment (review n2)', () => {
    expect(
      resolveMarkdownLinkHref(
        { kind: 'repo', path: 'docs/usage.md', isDir: false, fragment: '#install' },
        { isPullRequest: true, repo, sha: 'abc' },
      ),
    ).toBe('https://github.com/noi/serpiff/blob/abc/docs/usage.md#install');
  });

  it('unwraps (returns null) for a local_branch session', () => {
    expect(
      resolveMarkdownLinkHref(
        { kind: 'repo', path: 'docs/usage.md', isDir: false, fragment: null },
        { isPullRequest: false, repo, sha: 'abc' },
      ),
    ).toBeNull();
  });

  it('unwraps when the repo owner/name is not known yet', () => {
    expect(
      resolveMarkdownLinkHref(
        { kind: 'repo', path: 'docs/usage.md', isDir: false, fragment: null },
        { isPullRequest: true, repo: null, sha: 'abc' },
      ),
    ).toBeNull();
  });

  it('always unwraps the outside sentinel, regardless of session kind', () => {
    expect(resolveMarkdownLinkHref({ kind: 'outside' }, { isPullRequest: true, repo, sha: 'abc' })).toBeNull();
  });

  it('always unwraps the invalid sentinel too (review n9)', () => {
    expect(resolveMarkdownLinkHref({ kind: 'invalid' }, { isPullRequest: true, repo, sha: 'abc' })).toBeNull();
  });
});

describe('parseSrcset (review n3)', () => {
  it('splits multiple plain candidates with descriptors', () => {
    expect(parseSrcset('a.png 1x, b.png 2x')).toEqual([
      { url: 'a.png', descriptor: '1x' },
      { url: 'b.png', descriptor: '2x' },
    ]);
  });

  it('handles a url with no descriptor', () => {
    expect(parseSrcset('a.png')).toEqual([{ url: 'a.png', descriptor: '' }]);
  });

  it('splits a url immediately followed by a comma and space', () => {
    expect(parseSrcset('a.png, b.png 2x')).toEqual([
      { url: 'a.png', descriptor: '' },
      { url: 'b.png', descriptor: '2x' },
    ]);
  });

  it('does NOT split a comma with no surrounding whitespace out of the url', () => {
    // `a,b.png` is one URL with a literal comma in it, not two candidates.
    expect(parseSrcset('a,b.png 1x')).toEqual([{ url: 'a,b.png', descriptor: '1x' }]);
  });

  it('does not split a data: URI on its own internal comma', () => {
    expect(parseSrcset('data:image/png;base64,AAA 2x')).toEqual([
      { url: 'data:image/png;base64,AAA', descriptor: '2x' },
    ]);
  });

  it('ignores blank entries from stray commas/whitespace', () => {
    expect(parseSrcset(' a.png 1x , , b.png 2x ')).toEqual([
      { url: 'a.png', descriptor: '1x' },
      { url: 'b.png', descriptor: '2x' },
    ]);
  });

  // -- Review m1' (security, re-review): non-nesting parens -------------

  it('does not nest parentheses (the exact m1\' regression shape)', () => {
    // A depth-counting version of this function sees ONE candidate here
    // (the comma sits at depth 1); the corrected non-nesting version — and
    // any real browser — sees TWO, splitting right after the first `)`.
    expect(parseSrcset('a.png 1x((),/api/sessions/1/events 2x')).toEqual([
      { url: 'a.png', descriptor: '1x(()' },
      { url: '/api/sessions/1/events', descriptor: '2x' },
    ]);
  });

  it('does not nest parentheses (comma-then-paren variant)', () => {
    expect(parseSrcset('a.png 1x(,)x,/api/x 2x')).toEqual([
      { url: 'a.png', descriptor: '1x(,)x' },
      { url: '/api/x', descriptor: '2x' },
    ]);
  });

  it('does not nest parentheses (space-then-parens variant)', () => {
    expect(parseSrcset('a.png 1x (),javascript:x 1x')).toEqual([
      { url: 'a.png', descriptor: '1x ()' },
      { url: 'javascript:x', descriptor: '1x' },
    ]);
  });
});

describe('isValidSrcsetDescriptor (review m1\')', () => {
  it('accepts width/height/density descriptors', () => {
    expect(isValidSrcsetDescriptor('')).toBe(true);
    expect(isValidSrcsetDescriptor('480w')).toBe(true);
    expect(isValidSrcsetDescriptor('320h')).toBe(true);
    expect(isValidSrcsetDescriptor('2x')).toBe(true);
    expect(isValidSrcsetDescriptor('1.5x')).toBe(true);
    expect(isValidSrcsetDescriptor('.5x')).toBe(true);
    expect(isValidSrcsetDescriptor('2e1x')).toBe(true);
    expect(isValidSrcsetDescriptor('2E+1x')).toBe(true);
  });

  it('rejects more than two tokens, or both w and x together', () => {
    expect(isValidSrcsetDescriptor('1x 2x 3x')).toBe(false);
    expect(isValidSrcsetDescriptor('480w 2x')).toBe(false);
  });

  it('rejects anything containing parens or other garbage (the m1\' cases)', () => {
    expect(isValidSrcsetDescriptor('1x(()')).toBe(false);
    expect(isValidSrcsetDescriptor('1x(,)x')).toBe(false);
    expect(isValidSrcsetDescriptor('()')).toBe(false);
    expect(isValidSrcsetDescriptor('x')).toBe(false);
    expect(isValidSrcsetDescriptor('-1x')).toBe(false);
    expect(isValidSrcsetDescriptor('1xx')).toBe(false);
  });
});

describe('rewriteSrcset', () => {
  it('maps each candidate URL, keeping its own descriptor', () => {
    const result = rewriteSrcset('a.png 1x, b.png 2x', (url) => `mapped/${url}`);
    expect(result).toBe('mapped/a.png 1x, mapped/b.png 2x');
  });

  it('keeps a candidate with no descriptor', () => {
    expect(rewriteSrcset('a.png', (url) => `mapped/${url}`)).toBe('mapped/a.png');
  });

  it('drops a candidate whose mapper returns null', () => {
    const result = rewriteSrcset('a.png 1x, b.png 2x', (url) => (url === 'a.png' ? null : `mapped/${url}`));
    expect(result).toBe('mapped/b.png 2x');
  });

  it('returns an empty string when every candidate is dropped', () => {
    expect(rewriteSrcset('a.png 1x', () => null)).toBe('');
  });

  it('ignores blank entries from stray commas/whitespace', () => {
    expect(rewriteSrcset(' a.png 1x , , b.png 2x ', (url) => url)).toBe('a.png 1x, b.png 2x');
  });

  it('does not split a comma inside a url across two mapUrl calls', () => {
    const seen: string[] = [];
    const result = rewriteSrcset('a,b.png 1x', (url) => {
      seen.push(url);
      return url;
    });
    expect(seen).toEqual(['a,b.png']);
    expect(result).toBe('a,b.png 1x');
  });

  // -- Review m1' (security, re-review): the three regression cases -----

  it('drops a candidate with an invalid descriptor before mapUrl ever sees it', () => {
    const seen: string[] = [];
    const result = rewriteSrcset('a.png 1x((),/api/sessions/1/events 2x', (url) => {
      seen.push(url);
      return `mapped/${url}`;
    });
    // `mapUrl` is called for the SECOND candidate only — the first was
    // dropped (bad descriptor) before ever reaching it.
    expect(seen).toEqual(['/api/sessions/1/events']);
    expect(result).toBe('mapped//api/sessions/1/events 2x');
  });

  it('drops a candidate with a comma-then-paren descriptor before mapUrl sees it', () => {
    const seen: string[] = [];
    rewriteSrcset('a.png 1x(,)x,/api/x 2x', (url) => {
      seen.push(url);
      return url;
    });
    expect(seen).toEqual(['/api/x']);
  });

  it('drops both candidates for the space-then-parens + javascript: case', () => {
    const result = rewriteSrcset('a.png 1x (),javascript:x 1x', (url) =>
      url.startsWith('javascript:') ? null : url,
    );
    expect(result).toBe('');
  });
});

describe('brokenImageInfo', () => {
  it('not_found: uses alt when given', () => {
    expect(brokenImageInfo('gear', 'docs/images/gear.png', 'not_found')).toEqual({
      label: 'gear',
      title: 'docs/images/gear.png — not found in this commit',
    });
  });

  it("not_found: falls back to the path's own filename when alt is empty", () => {
    expect(brokenImageInfo('', 'docs/images/flow.png', 'not_found')).toEqual({
      label: 'flow.png',
      title: 'docs/images/flow.png — not found in this commit',
    });
  });

  it('not_found: falls back to whitespace-only alt too', () => {
    expect(brokenImageInfo('   ', 'a.png', 'not_found')).toEqual({
      label: 'a.png',
      title: 'a.png — not found in this commit',
    });
  });

  it('outside: uses alt in both label and title when given', () => {
    expect(brokenImageInfo('logo', null, 'outside')).toEqual({
      label: 'logo',
      title: 'logo — outside the repository',
    });
  });

  it('outside: an empty alt labels it "outside the repository" with no leading dash (review n6)', () => {
    expect(brokenImageInfo('', null, 'outside')).toEqual({
      label: 'outside the repository',
      title: 'image — outside the repository',
    });
  });

  it('outside: an empty alt with a path falls back to the path in the title (review n6)', () => {
    expect(brokenImageInfo('', 'docs', 'outside')).toEqual({
      label: 'outside the repository',
      title: 'docs — outside the repository',
    });
  });

  // -- Review n9: the 'invalid' reason -----------------------------------

  it('invalid: uses alt when given', () => {
    expect(brokenImageInfo('logo', null, 'invalid')).toEqual({
      label: 'logo',
      title: 'logo — not an image path',
    });
  });

  it('invalid: an empty alt with no path (the query-only/empty-href case)', () => {
    expect(brokenImageInfo('', null, 'invalid')).toEqual({
      label: 'not an image path',
      title: 'image — not an image path',
    });
  });

  it('invalid: an empty alt WITH a path (the directory-image case) uses the path', () => {
    expect(brokenImageInfo('', 'docs', 'invalid')).toEqual({
      label: 'not an image path',
      title: 'docs — not an image path',
    });
  });
});

describe('hasRepoRelativeImage (Issue #229)', () => {
  const repo = 'https://repo.serpiff.invalid/docs/a.png';
  it('finds an in-repo relative img src', () => {
    expect(hasRepoRelativeImage(`<p><img src="${repo}" alt="a"></p>`)).toBe(true);
  });
  it('finds one in an img or source srcset candidate', () => {
    expect(hasRepoRelativeImage(`<img srcset="https://x.test/b.png 1x, ${repo} 2x">`)).toBe(true);
    expect(hasRepoRelativeImage(`<picture><source srcset="${repo}"><img src="https://x.test/b.png"></picture>`)).toBe(true);
  });
  it('ignores remote, outside and invalid images, and repo links', () => {
    expect(hasRepoRelativeImage('<img src="https://x.test/b.png">')).toBe(false);
    expect(hasRepoRelativeImage('<img src="https://outside.serpiff.invalid/">')).toBe(false);
    expect(hasRepoRelativeImage('<img src="https://invalid.serpiff.invalid/">')).toBe(false);
    expect(hasRepoRelativeImage(`<a href="${repo}">a</a>`)).toBe(false);
    expect(hasRepoRelativeImage('<p>plain</p>')).toBe(false);
  });
});
