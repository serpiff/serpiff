// Web-side counterpart to `crates/core/src/markdown.rs`'s `sanitizer_for_file`
// (Issue #109 a2/a4, docs/design.md §19 "ファイル内の相対 URL"): the server
// already resolved a rendered FILE's every relative `href`/`src`/`srcset`
// into one of two sentinels — `https://repo.serpiff.invalid/<path>[/]`
// (still inside the repo, a trailing `/` marking a DIRECTORY — review n1)
// or `https://outside.serpiff.invalid/` (walked past the repo root, or
// nothing to resolve at all — a query-only link, review n1) — because it
// has no `session_id`/`side` of its own to build a real URL with. This
// module does the second pass, once those two things ARE known: turn a
// repo sentinel into `blobUrl(sessionId, side, path, v)` (images) or a
// GitHub blob/tree link/an unwrapped plain link (anchors), and turn an
// outside sentinel into the "outside the repository" placeholder.
//
// Split the way `crates/core/src/markdown.rs`'s own doc asks for: pure,
// unit-tested mapping functions above the fold (vitest runs `*.test.ts` in
// the `node` environment — no DOM at all, see `web/vite.config.ts`), and the
// `<template>`-based rewrite (needs a real DOM — covered by
// `markdownUrls.dom.test.ts`, which opts into `happy-dom` per-file via a
// `// @vitest-environment` pragma, review n4) below.
//
// Review m1 (security): the server's own `filter_attribute` is the actual
// trust boundary — it drops any author-written `href`/`src`/`srcset`
// candidate that names the `*.serpiff.invalid` sentinel host BEFORE it
// ever reaches this module (see `crates/core/src/markdown.rs`'s
// `is_serpiff_invalid_host`). Everything in this module that re-validates
// a decoded path (`classifyMarkdownUrl`, `isSafeBlobUrl`) is defense in
// depth on top of that, not the primary defense — an earlier version of
// this module's own doc claimed the opposite (that the blob route's own
// path check was what kept a forged sentinel from escaping the repo),
// which undersold the actual risk: a forged ABSOLUTE sentinel bypasses the
// server's relative-URL resolver entirely, and without a check on THIS
// side too, `blobUrl` would build a URL whose `..` segments the BROWSER
// itself collapses before ever sending the request — reaching an arbitrary
// same-origin `/api/...` route, startup token included.

import { blobUrl } from '../api/client';
import type { BlobSide, SessionId } from '../api/types';
import { translator, type T } from '../i18n';
import { scopeBlobRoute } from './diffSource';
import type { DiffScope } from './diffSource';
import { githubBlobUrl, githubTreeUrl } from './githubUrl';

/** Must match `crates/core/src/markdown.rs`'s `REPO_SENTINEL_PREFIX`
 * exactly — the server never emits anything else for an in-repo relative
 * URL found in a rendered file. */
const REPO_SENTINEL_PREFIX = 'https://repo.serpiff.invalid/';
/** Must match `crates/core/src/markdown.rs`'s `OUTSIDE_SENTINEL` exactly. */
const OUTSIDE_SENTINEL = 'https://outside.serpiff.invalid/';
/** Must match `crates/core/src/markdown.rs`'s `INVALID_SENTINEL` exactly
 * (review n9) — distinct from `OUTSIDE_SENTINEL`: "there was never a path
 * to resolve at all" (`?tab=1`, `![i]()`), not "resolved, but past the
 * root". */
const INVALID_SENTINEL = 'https://invalid.serpiff.invalid/';
/** Substring present in EVERY sentinel and nothing else this module cares
 * about — `rewriteMarkdownBlockHtml`'s own fast path (review n5): most
 * blocks (a plain paragraph, a heading, ...) contain no sentinel at all,
 * so checking this once up front skips the `<template>` parse/`querySelectorAll`
 * entirely for them. */
const SENTINEL_MARKER = '.serpiff.invalid/';

/** Every `<img>`/`<source>` start tag in a block's HTML, and the `src`/
 * `srcset` attribute values inside one (quoted either way, or bare). */
const IMAGE_TAG_RE = /<(?:img|source)\b[^>]*>/gi;
const IMAGE_URL_ATTR_RE = /\s(src|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

/**
 * Whether `html` (a rendered block's server HTML, sentinels still in place)
 * has an `<img>`/`<source>` whose `src` or any `srcset` candidate is an
 * in-repo relative URL (`classifyMarkdownUrl`'s `'repo'`) — one
 * `rewriteMarkdownBlockHtml` resolves against the block's OWN side (base at
 * `baseSha`, head at `headSha`), so the same HTML on both sides can still
 * show two different images. Issue #229: `lib/unified.ts`'s
 * `renderedBlocksSame` never calls such a pair the same.
 */
export function hasRepoRelativeImage(html: string): boolean {
  if (!html.includes(REPO_SENTINEL_PREFIX)) return false;
  for (const tag of html.match(IMAGE_TAG_RE) ?? []) {
    for (const m of tag.matchAll(IMAGE_URL_ATTR_RE)) {
      const value = m[2] ?? m[3] ?? m[4] ?? '';
      const urls = m[1]!.toLowerCase() === 'srcset' ? parseSrcset(value).map((c) => c.url) : [value];
      if (urls.some((url) => classifyMarkdownUrl(url).kind === 'repo')) return true;
    }
  }
  return false;
}

/** What a `href`/`src`/`srcset` candidate URL turned out to be, once
 * classified by `classifyMarkdownUrl`. */
export type MarkdownUrlTarget =
  | { kind: 'repo'; path: string; isDir: boolean; fragment: string | null }
  | { kind: 'outside' }
  | { kind: 'invalid' }
  | { kind: 'other' };

/** Whether `segment` (one already percent-DECODED `/`-separated piece of a
 * classified repo path) is safe to use as a `git cat-file`/blob-route path
 * segment — the same rules #108's `is_safe_blob_path` (`crates/core/src/session.rs`)
 * applies server-side, mirrored here as this module's own independent
 * check (review m1: defense in depth, not the primary boundary — see this
 * module's own doc comment): not empty, not `.`/`..`, no backslash, no
 * control character, and (review n8) no LITERAL `/` — which can only mean
 * the original encoded segment was actually `%2F` (an encoded path
 * separator smuggled inside what the sentinel claimed was ONE segment),
 * since a real segment never legitimately contains a raw `/` of its own
 * after `REPO_SENTINEL_PREFIX`'s own `/`-splitting already ran.
 */
function isSafeRepoPathSegment(segment: string): boolean {
  if (segment === '' || segment === '.' || segment === '..') return false;
  if (segment.includes('\\') || segment.includes('/')) return false;
  for (let i = 0; i < segment.length; i++) {
    const code = segment.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/**
 * Classifies one URL string exactly as it appears in a rendered file's
 * sanitized HTML (`getAttribute`, not the `.src`/`.href` IDL property — see
 * `rewriteMarkdownBlockHtml`'s own doc on why). `'other'` covers everything
 * that ISN'T one of this module's own two sentinels: an absolute
 * `http`/`https` URL a Markdown author wrote directly. A value that DOES
 * start with `REPO_SENTINEL_PREFIX` but fails validation (review m1 —
 * `isSafeRepoPathSegment`, a malformed percent-encoding) never falls back
 * to `'other'` — it becomes `'outside'` instead (the safe placeholder/
 * unwrap fallback), since something claiming to be a repo sentinel that
 * doesn't decode to a legitimate path is never treated as an ordinary
 * external URL.
 *
 * A trailing `/` on the sentinel path (or an entirely empty one, the repo
 * root) marks a DIRECTORY (review n1, `isDir`); a `#fragment` on the
 * sentinel is split off and decoded separately (review n2) — never treated
 * as part of the path.
 */
export function classifyMarkdownUrl(url: string): MarkdownUrlTarget {
  if (url === OUTSIDE_SENTINEL) return { kind: 'outside' };
  if (url === INVALID_SENTINEL) return { kind: 'invalid' };
  if (!url.startsWith(REPO_SENTINEL_PREFIX)) return { kind: 'other' };
  const rest = url.slice(REPO_SENTINEL_PREFIX.length);
  const hashAt = rest.indexOf('#');
  const beforeFragment = hashAt === -1 ? rest : rest.slice(0, hashAt);
  const fragment = hashAt === -1 ? null : rest.slice(hashAt);

  let encoded = beforeFragment;
  let isDir = false;
  if (encoded === '') {
    isDir = true;
  } else if (encoded.endsWith('/')) {
    isDir = true;
    encoded = encoded.slice(0, -1);
  }
  if (encoded === '') {
    return { kind: 'repo', path: '', isDir: true, fragment };
  }

  const rawSegments = encoded.split('/');
  const segments: string[] = [];
  for (const raw of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return { kind: 'outside' };
    }
    if (!isSafeRepoPathSegment(decoded)) return { kind: 'outside' };
    segments.push(decoded);
  }
  return { kind: 'repo', path: segments.join('/'), isDir, fragment };
}

/**
 * Review m1 (security, defense in depth): re-checks a `blobUrl(...)`
 * result actually still points at the blob route it claims to, for THIS
 * `sessionId`/`side`, once the browser's own `URL` parser has normalized
 * it (collapsed any `..`, resolved it against `origin`) — the same
 * normalization step that made a forged ABSOLUTE sentinel dangerous in the
 * first place (see this module's own doc comment) also means a genuinely
 * well-formed `blobUrl` result should always survive this check
 * unchanged; anything that doesn't is treated as unsafe. `origin` is a
 * parameter (not read from `window.location` in here) so this stays a
 * pure, `node`-environment-testable function — `rewriteMarkdownBlockHtml`
 * passes `window.location.origin`.
 */
export function isSafeBlobUrl(
  url: string,
  origin: string,
  sessionId: SessionId,
  side: BlobSide,
  commit?: DiffScope,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url, origin);
  } catch {
    return false;
  }
  // docs/design.md §28: a commit's blob route (`base` = the first parent).
  const prefix = `/api/sessions/${sessionId}/${scopeBlobRoute(commit, side)}/`;
  return parsed.pathname.startsWith(prefix);
}

/**
 * Where a resolved `<a href>`/image-wrapping link goes (Issue #109 a4,
 * b6 "相対リンク"; review n1/n2/n9): `null` means "unwrap the anchor, keep
 * its children as plain text" — a `local_branch` session (no GitHub PR to
 * link into), a repo whose owner/name this session doesn't have on hand
 * yet, or `target.kind === 'invalid'` (review n9: there was never a path
 * to link to at all, same treatment as `'outside'`) — a string is the
 * GitHub blob/tree URL to set `href` to — `isDir` picks `githubTreeUrl`
 * over `githubBlobUrl` (review n1: a directory
 * reference has no file to `blob/`), and `fragment` (review n2), if any,
 * is appended to whichever one this resolves to. `target.kind === 'other'`
 * is never passed here — the caller (`rewriteMarkdownBlockHtml`) leaves
 * those hrefs alone entirely.
 */
export function resolveMarkdownLinkHref(
  target:
    | { kind: 'repo'; path: string; isDir: boolean; fragment: string | null }
    | { kind: 'outside' }
    | { kind: 'invalid' },
  ctx: { isPullRequest: boolean; repo: { owner: string; name: string } | null; sha: string },
): string | null {
  if (target.kind === 'outside' || target.kind === 'invalid') return null;
  if (!ctx.isPullRequest || ctx.repo === null) return null;
  const base = target.isDir
    ? githubTreeUrl(ctx.repo, ctx.sha, target.path)
    : githubBlobUrl(ctx.repo, ctx.sha, target.path);
  return target.fragment ? `${base}${target.fragment}` : base;
}

/**
 * Tokenizes a `srcset` attribute value into `{ url, descriptor }` pairs,
 * mirroring `crates/core/src/markdown.rs`'s `parse_srcset` (review n3) —
 * follows the WHATWG "parse a srcset attribute" algorithm closely enough
 * for this module's purposes, rather than a naive `value.split(',')`
 * (which mangles a URL that legitimately contains a comma — a `data:`
 * URI's own `;base64,`, or just a filename like `a,b.png`).
 *
 * The algorithm: skip leading whitespace/commas; collect non-whitespace
 * characters as the URL (a comma is NOT whitespace, so it survives inside
 * the URL token unless it's immediately followed by whitespace/end); if
 * that URL ends in one or more commas, strip them and treat it as a
 * URL-only candidate with no descriptor (a comma directly after a URL, no
 * space, ends that candidate right there); otherwise skip whitespace and
 * collect the descriptor up to the next comma that isn't inside a
 * parenthesized group — review m1' (security, re-review): NON-nesting, a
 * single boolean flag rather than a depth counter, matching the spec/every
 * real browser exactly. `(` enters "in parens"; the FIRST `)` after that
 * leaves it; a `(` seen while ALREADY in parens does nothing special (it's
 * just ordinary descriptor text, same as any other character) — it does
 * NOT increase anything to require a second `)`. A depth-counting version
 * of this function (what this module originally shipped with) disagrees
 * with a real browser the moment a descriptor contains more `(` than `)`
 * before the next comma: `"1x((),/api/sessions/1/events 2x"` is ONE
 * candidate to a depth counter (the comma sits at depth 1, so it's not a
 * separator) but TWO to a real browser (and to this corrected version):
 * `{url: "a.png", descriptor: "1x(()"}` then `{url:
 * "/api/sessions/1/events", descriptor: "2x"}`. The security consequence:
 * a URL folded into what this function thought was an opaque, never-
 * resolved descriptor string is, to the browser that later re-parses THIS
 * FUNCTION'S OWN OUTPUT, a live second candidate — one `rewriteSrcset`'s
 * own `mapUrl` never got a chance to validate/resolve at all, fetched by
 * the browser exactly as written.
 */
export function parseSrcset(value: string): { url: string; descriptor: string }[] {
  const len = value.length;
  const isAsciiWhitespace = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\f' || c === '\r';
  let pos = 0;
  const candidates: { url: string; descriptor: string }[] = [];
  while (pos < len) {
    while (pos < len && (isAsciiWhitespace(value[pos]) || value[pos] === ',')) pos++;
    if (pos >= len) break;
    const urlStart = pos;
    while (pos < len && !isAsciiWhitespace(value[pos])) pos++;
    let urlEnd = pos;
    let hadTrailingCommas = false;
    while (urlEnd > urlStart && value[urlEnd - 1] === ',') {
      urlEnd--;
      hadTrailingCommas = true;
    }
    const url = value.slice(urlStart, urlEnd);
    if (hadTrailingCommas) {
      if (url !== '') candidates.push({ url, descriptor: '' });
      continue;
    }
    while (pos < len && isAsciiWhitespace(value[pos])) pos++;
    const descStart = pos;
    let inParens = false;
    while (pos < len) {
      const c = value[pos];
      if (inParens) {
        if (c === ')') inParens = false;
      } else if (c === '(') {
        inParens = true;
      } else if (c === ',') {
        break;
      }
      pos++;
    }
    const descriptor = value.slice(descStart, pos).trim();
    if (pos < len) pos++; // Consume the separating comma itself.
    if (url !== '') candidates.push({ url, descriptor });
  }
  return candidates;
}

/** `^\d+w$` — a width descriptor (e.g. `480w`). */
const WIDTH_DESCRIPTOR = /^\d+w$/;
/** `^\d+h$` — a height descriptor (e.g. `320h`). */
const HEIGHT_DESCRIPTOR = /^\d+h$/;
/** `^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?x$` — a pixel-density descriptor
 * (`2x`, `1.5x`, `.5x`, `2e1x`). */
const DENSITY_DESCRIPTOR = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?x$/;

/**
 * Review m1' (security, re-review): whether `descriptor` (the whitespace-
 * separated token list `parseSrcset` collected after one candidate's URL)
 * is one of the shapes HTML itself actually defines — empty (no descriptor
 * at all), or 1-2 tokens each matching EXACTLY a width/height/density
 * descriptor, never a `w` token together with an `x` token. Anything else
 * — in particular anything containing the `(`/`)` `parseSrcset`'s own "in
 * parens" state lets through as literal descriptor text — fails
 * validation; `rewriteSrcset` drops the WHOLE candidate over it, url
 * included. Layered ON TOP OF `parseSrcset`'s own non-nesting-parens fix,
 * not a replacement for it — see that function's own doc for which one is
 * the actual security property (agreeing with the browser about candidate
 * boundaries) versus this additional guard (never trusting whatever ends
 * up in a descriptor slot once boundaries agree). Mirrors
 * `crates/core/src/markdown.rs`'s `is_valid_srcset_descriptor`.
 */
export function isValidSrcsetDescriptor(descriptor: string): boolean {
  if (descriptor === '') return true;
  const tokens = descriptor.split(/\s+/).filter((t) => t !== '');
  if (tokens.length === 0 || tokens.length > 2) return false;
  let hasW = false;
  let hasX = false;
  for (const token of tokens) {
    if (WIDTH_DESCRIPTOR.test(token)) {
      hasW = true;
    } else if (HEIGHT_DESCRIPTOR.test(token)) {
      // Neither flag — see the Rust mirror's own doc on why `h` isn't
      // restricted by this allowlist beyond matching its own shape.
    } else if (DENSITY_DESCRIPTOR.test(token)) {
      hasX = true;
    } else {
      return false;
    }
  }
  return !(hasW && hasX);
}

/**
 * Rewrites a `srcset` attribute's candidate list (tokenized by
 * `parseSrcset`), resolving each candidate's URL via `mapUrl` and keeping
 * its descriptor unchanged — `mapUrl` returns `string` to replace the URL
 * with, or `null` to drop the whole candidate (an outside-the-repo or
 * directory image, or a scheme `rewriteMarkdownBlockHtml`'s own `mapUrl`
 * rejects — see that function's own doc). A candidate whose descriptor
 * fails `isValidSrcsetDescriptor` (review m1') is dropped WHOLE, url
 * included, before `mapUrl` is even called. Returns `''` when every
 * candidate was dropped — the caller removes the attribute entirely rather
 * than setting it to an empty string.
 */
export function rewriteSrcset(value: string, mapUrl: (url: string) => string | null): string {
  const rewritten = parseSrcset(value)
    .filter(({ descriptor }) => isValidSrcsetDescriptor(descriptor))
    .map(({ url, descriptor }) => {
      const mapped = mapUrl(url);
      if (mapped === null) return null;
      return descriptor === '' ? mapped : `${mapped} ${descriptor}`;
    })
    .filter((candidate): candidate is string => candidate !== null);
  return rewritten.join(', ');
}

/** Whether `url` parses as an absolute `http:`/`https:` URL — used by
 * `rewriteMarkdownBlockHtml`'s `mapUrl` to decide whether an `'other'`-
 * classified `srcset` candidate (review n3: e.g. a `data:` URI, which
 * `crates/core/src/markdown.rs`'s own `resolve_srcset_url` already drops
 * server-side — this is defense in depth, not the primary filter) survives
 * or gets dropped. */
function isHttpOrHttpsAbsoluteUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/** The broken-image placeholder's label/tooltip text (Issue #109 b6, the
 * agreed mock, revised by review n6/n9) — pure so it's unit-testable
 * without touching the DOM; `buildBrokenImagePlaceholder` below is the
 * thin DOM glue that actually places these two strings into a `<span>`.
 *
 * - `'not_found'` (a repo image that 404s once actually fetched — always
 *   has a `path`, the repo-relative path that was attempted): label is
 *   `alt` if non-empty, else the path's own filename; title is
 *   `"<path> — not found in this commit"`, matching the mock exactly.
 * - `'outside'` (the sentinel meant "resolved, but past the repo root" —
 *   the ORIGINAL path was never kept, so `path` is always `null` here,
 *   except when a caller passes one defensively): review n6 — an EMPTY
 *   `alt` no longer produces a blank label/a title with a leading " — ";
 *   label becomes `"outside the repository"`, and title's prefix falls
 *   back to `path ?? 'image'` (in practice always `'image'`, since `path`
 *   is never actually given for this reason). A non-empty `alt` keeps the
 *   original shape (`"<alt> — outside the repository"` for both label and
 *   title's prefix).
 * - `'invalid'` (review n9: there was never a PATH to resolve at all —
 *   `![i]()`/`?tab=1` on the server side, or a DIRECTORY repo sentinel
 *   used as an image `src` on the web side, which resolves to a real path
 *   but not a fetchable file): same shape as `'outside'`, just "not an
 *   image path" instead of "outside the repository" — `path` IS given for
 *   the directory case (the directory's own path), `null` for the
 *   server-side empty/query-only case.
 */
export function brokenImageInfo(
  alt: string,
  path: string | null,
  reason: 'not_found' | 'outside' | 'invalid',
  t: T = translator('en'), // the default is for the tests; the app always passes one
): { label: string; title: string } {
  const trimmedAlt = alt.trim();
  if (reason === 'outside' || reason === 'invalid') {
    const suffix = reason === 'outside' ? t('diff.rendered.image.outside') : t('diff.rendered.image.invalid');
    if (trimmedAlt !== '') {
      return { label: alt, title: `${alt} — ${suffix}` };
    }
    return { label: suffix, title: `${path ?? t('diff.rendered.image.name')} — ${suffix}` };
  }
  const filename = path !== null ? path.split('/').pop() || path : '';
  const label = trimmedAlt !== '' ? alt : filename;
  return { label, title: `${path ?? filename} — ${t('diff.rendered.image.notFound')}` };
}

// -- DOM glue (DOM-dependent — see `markdownUrls.dom.test.ts`, review n4) -

/** Per-pane context `rewriteMarkdownBlockHtml` needs — one side (base OR
 * head) of one rendered block, already narrowed from `MarkdownFileUrlContext`
 * (below) by `markdownBlockUrlContext`. */
export interface MarkdownBlockUrlContext {
  sessionId: SessionId;
  side: BlobSide;
  /** The commit whose blobs are read (docs/design.md §28), or absent / `null`
   * for the session's own diff. */
  commit?: DiffScope;
  /** `blobUrl`'s own cache-busting `v` — see that function's doc. Review
   * m2/re-review: this is `SessionInfo.head_sha` (`RenderedDiff.tsx`'s own
   * `sessionHeadSha` prop), NOT `FileDiff.head_sha` from the line-diff
   * query — that query is only guaranteed to run at all while its own file
   * is EXPANDED (`FileDiffBody`'s `nearViewport`/IntersectionObserver
   * gating, docs/design.md §2 "遅延取得"), so a `v` sourced from it could
   * stay `undefined` indefinitely for a file that's visible in rendered
   * mode without ever having been "seen" by that gate — a real repro seen
   * in the app itself, not merely a race in theory. `SessionInfo.head_sha`
   * is always known synchronously (a required prop, present from this
   * component's very first render), so `v` is never "not yet known" here —
   * an image's `src` is fully resolvable on the FIRST render, which is
   * also what satisfies the "never load twice" property the earlier
   * `vReady` gate (since removed) existed for: there is no longer a later
   * value for `v` to change TO after mount. It still changes over the
   * component's LIFETIME exactly when it should — a Refresh that moves
   * the session's head re-renders with a new `sessionHeadSha`, which is a
   * genuine "the content may have changed" reload, the same as
   * `ImageDiff.tsx`'s own `v`. */
  v: string;
  isPullRequest: boolean;
  repo: { owner: string; name: string } | null;
  /** This SIDE's own commit sha (`merge_base_sha` for `'base'`, `head_sha`
   * for `'head'`) — the GitHub blob/tree URL a resolved link/image-
   * wrapping link opens to. */
  sha: string;
  /** `Markdown.module.css`'s own hashed `.broken`/`.brokenLabel` class
   * names — see `buildBrokenImagePlaceholder`'s own doc on why these are
   * threaded through rather than imported directly in this plain-TS module. */
  brokenClassNames: { broken: string; label: string };
  /** `window.location.origin`, threaded through so `isSafeBlobUrl`'s own
   * check stays a pure function taking it as a parameter rather than
   * reading a DOM global itself. */
  origin: string;
  /** The texts of a broken image's placeholder (docs/design.md §44). Optional only so the tests that
   * build a context by hand keep working; English when absent. */
  t?: T;
}

/** Everything `RenderedDiff.tsx` knows once, for the whole file — both
 * sides' shas, since a single row can have a base pane AND a head pane, each
 * needing its OWN side's sha. `markdownBlockUrlContext` narrows this to one
 * side right before a `HtmlBlockPane` actually renders. */
export interface MarkdownFileUrlContext {
  sessionId: SessionId;
  /** See `MarkdownBlockUrlContext.commit`. */
  commit?: DiffScope;
  /** `SessionInfo.head_sha` — see `MarkdownBlockUrlContext.v`'s own doc on
   * why this (not the line-diff query's `FileDiff.head_sha`) is the right
   * source: always known synchronously, unlike a query that may not even
   * be RUNNING yet for a file rendered-mode alone never expands the raw
   * view for. */
  v: string;
  isPullRequest: boolean;
  repo: { owner: string; name: string } | null;
  baseSha: string;
  headSha: string;
  brokenClassNames: { broken: string; label: string };
  origin: string;
  /** See `MarkdownBlockUrlContext.t`. */
  t: T;
}

/** Narrows `MarkdownFileUrlContext` to one side's `MarkdownBlockUrlContext`
 * — see that type's own doc. */
export function markdownBlockUrlContext(ctx: MarkdownFileUrlContext, side: BlobSide): MarkdownBlockUrlContext {
  return {
    sessionId: ctx.sessionId,
    commit: ctx.commit ?? null,
    side,
    v: ctx.v,
    isPullRequest: ctx.isPullRequest,
    repo: ctx.repo,
    sha: side === 'base' ? ctx.baseSha : ctx.headSha,
    brokenClassNames: ctx.brokenClassNames,
    origin: ctx.origin,
    t: ctx.t,
  };
}

/** The "image with a slash" icon the agreed mock uses (Issue #109 b6,
 * 2026-09-24) — a static, trusted SVG string (no interpolation, so this is
 * safe to assign via `innerHTML`); the label next to it is untrusted
 * (a Markdown author's own `alt`) and always goes in through `setAttribute`
 * (`data-label` / `aria-label`, never a text node — Issue #251) instead, in
 * `buildBrokenImagePlaceholder` below. */
const BROKEN_IMAGE_ICON_SVG =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" ' +
  'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="2" y="2.5" width="12" height="11" rx="1.5"></rect>' +
  '<path d="M2.5 11l3.5-3.5 3 3M9.5 9.5l1.5-1.5 2.5 2.5"></path>' +
  '<path d="M2 2l12 12"></path>' +
  '</svg>';

/** The attribute a placeholder carries its replaced image's key in (docs/design.md
 * §19 "画像の印", #649). */
export const IMAGE_KEY_ATTR = 'data-serpiff-image-key';

/** The replaced `<img>`'s own `alt` and `title`, which a placeholder keeps
 * so the rendered diff compares it with the image it replaced (and with the
 * same image's placeholder) by those, not by the display label (§19 "書式の
 * 違い", #302). */
export const IMAGE_ALT_ATTR = 'data-serpiff-image-alt';
export const IMAGE_TITLE_ATTR = 'data-serpiff-image-title';

/** On a rewritten in-repository link: the repository path (a trailing `/` for
 * a directory) and `#fragment` it pointed to before `href` became a GitHub
 * URL, so the rendered diff can tell two links apart by target (#302). */
export const LINK_KEY_ATTR = 'data-serpiff-link-key';

/** Builds one broken-image placeholder `<span>` (Issue #109 b6) — used both
 * by `rewriteMarkdownBlockHtml` (the "outside the repository"/directory
 * case, found up front while still parsing) and `RenderedDiff.tsx`'s own
 * `onErrorCapture` handler (the "not found in this commit" case, found only
 * once the browser actually fails to load the `<img>`). `doc` is whichever
 * `Document` the result needs to belong to — the inert `<template>` content
 * document for the first case, the real live document for the second (an
 * element created in one document can't be inserted into another without
 * `importNode`, so this always takes the right one from its caller rather
 * than reaching for a global `document`). The label is NOT a text node
 * (Issue #251, docs/design.md §20 "検索"): search ranges are counted from
 * the server's raw HTML text, so any text added here would shift every later
 * match on screen. The label `<span>` is empty and carries `data-label`,
 * which the CSS draws through a pseudo-element; the outer `<span>` gets
 * `role="img"` + `aria-label` so a screen reader still gets it.
 * `classNames` are the CSS module's own hashed class names
 * (`Markdown.module.css`'s `.broken`/`.brokenLabel`) — passed in rather
 * than imported here, so this module stays plain TypeScript with no
 * CSS-module coupling of its own. */
export function buildBrokenImagePlaceholder(
  doc: Document,
  classNames: { broken: string; label: string },
  info: { label: string; title: string },
  imageKey: string | null = null,
  source: { alt: string; title: string } = { alt: '', title: '' },
): HTMLElement {
  const span = doc.createElement('span');
  span.className = classNames.broken;
  span.setAttribute(IMAGE_ALT_ATTR, source.alt);
  span.setAttribute(IMAGE_TITLE_ATTR, source.title);
  // docs/design.md §19 "画像の印" (#649): the replaced image's key (its repo
  // path when it has one, else the `src` it carries — for an outside or
  // invalid target the server has already replaced that with a fixed
  // sentinel URL, so those all share one key; `imageKey` in
  // `components/DiffView/renderedInlineDiffDom.ts`), so the placeholder
  // compares equal to the same image drawn on the other side.
  if (imageKey !== null) span.setAttribute(IMAGE_KEY_ATTR, imageKey);
  span.title = info.title;
  // Read out as one image named by the label (the visible label below has no
  // text node of its own — see this function's doc).
  span.setAttribute('role', 'img');
  span.setAttribute('aria-label', info.label);
  span.innerHTML = BROKEN_IMAGE_ICON_SVG;
  const label = doc.createElement('span');
  label.className = classNames.label;
  // Untrusted (`alt`) — always through `setAttribute`, never innerHTML. The
  // span stays EMPTY: `Markdown.module.css`'s `.brokenLabel::before` draws
  // `attr(data-label)`.
  label.setAttribute('data-label', info.label);
  span.appendChild(label);
  return span;
}

/** Removes `el` from its parent, keeping its children in its place — the
 * `local_branch`/repo-less-`pull_request` half of "unwrap the `<a>`" (Issue
 * #109 a4/b6). */
function unwrapElement(el: Element): void {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) parent.insertBefore(el.firstChild, el);
  parent.removeChild(el);
}

/**
 * Resolves one classified `'repo'` target to a real blob URL, or `null` if
 * it shouldn't be fetched at all — a directory (review n1: no file to
 * fetch), or the built URL fails `isSafeBlobUrl`'s own defense-in-depth
 * check (review m1). The target's `#fragment` (#188) is re-appended to the
 * result, as for a link; the checked URL itself never carries it.
 */
function resolveImageUrl(
  target: { kind: 'repo'; path: string; isDir: boolean; fragment: string | null },
  ctx: MarkdownBlockUrlContext,
): string | null {
  if (target.isDir) return null;
  const url = blobUrl(ctx.sessionId, ctx.side, target.path, ctx.v, ctx.commit);
  if (!isSafeBlobUrl(url, ctx.origin, ctx.sessionId, ctx.side, ctx.commit)) return null;
  // The fragment (e.g. `#gh-dark-mode-only`, #188) is re-appended like the
  // link side does; it is never part of the checked/fetched URL, the
  // repo path or the cache key (a fragment isn't sent in HTTP requests).
  return target.fragment ? `${url}${target.fragment}` : url;
}

/**
 * The whole second pass over one rendered block's sanitized HTML (Issue
 * #109 a4) — called from `RenderedDiff.tsx`'s `HtmlBlockPane` BEFORE the
 * HTML reaches `dangerouslySetInnerHTML`, so no image ever starts loading
 * from a still-unresolved sentinel URL. The HTML is parsed with a detached
 * `<template>` (see {@link parseInTemplate}), whose content belongs to an
 * INERT document (no browsing context: no image fetch, no script execution —
 * the same property `DOMParser` has), to walk and mutate before serializing
 * back to a string via `template.innerHTML`.
 *
 * Review n5: bails out immediately, returning `html` unchanged, if it
 * contains neither sentinel's own host fragment at all — most blocks (a
 * plain paragraph, a heading, a list with no images/links into the repo)
 * never need to be parsed in the first place.
 *
 * Reads every attribute with `getAttribute`, not the `.src`/`.href` IDL
 * property — the latter would resolve against the (inert, `about:blank`-ish)
 * parsed document's own base URL, which is fine for an ALREADY-absolute
 * sentinel but needlessly risks the browser's URL parser normalizing
 * something (case-folding the host, collapsing something in the path) that
 * then no longer matches `classifyMarkdownUrl`'s exact prefix check.
 *
 * Per element:
 * - `img[src]`: `'repo'`, a file, and `isSafeBlobUrl` agrees → stashes the
 *   decoded repo path as `data-serpiff-repo-path` (so a LATER load
 *   failure — `RenderedDiff.tsx`'s own `onErrorCapture` — can still build
 *   the same placeholder without re-parsing an already-overwritten `src`),
 *   then sets `src` to the resolved URL (with any `#fragment` re-appended,
 *   #188). `'outside'`, a directory, or a URL
 *   `isSafeBlobUrl` rejects → replaces the whole `<img>` with the
 *   placeholder right away. `'other'` → left alone entirely.
 * - `img[srcset]`/`source[srcset]`: each candidate resolved the same way
 *   `src` is, via `rewriteSrcset`+`mapUrl` — a candidate this module
 *   won't/can't resolve (directory, `isSafeBlobUrl` rejects, or a non-
 *   `http`/`https` `'other'` scheme like `data:`) is simply dropped, never
 *   replaced with a placeholder of its own (there's no per-candidate DOM
 *   node to replace) — the `<img>` fallback (its own `src`) or another
 *   surviving candidate is what actually shows. A resolved candidate keeps
 *   its `#fragment`, like `src`.
 * - `a[href]`: resolved via `resolveMarkdownLinkHref` — a GitHub blob/tree
 *   URL (with any `#fragment` re-appended) replaces `href`, `null` unwraps
 *   the anchor.
 */
export function rewriteMarkdownBlockHtml(html: string, ctx: MarkdownBlockUrlContext): string {
  if (!html.includes(SENTINEL_MARKER)) return html;

  const template = parseInTemplate(html);
  rewriteMarkdownUrlsIn(template.content, template.content.ownerDocument, () => ctx);
  return template.innerHTML;
}

/**
 * Parses `html` as a fragment in a detached `<template>` (Issue #662). The
 * content of a `<template>` belongs to an inert document with no browsing
 * context, so — like `DOMParser` — nothing loads (no image fetch) and no
 * script runs while it is parsed and mutated.
 *
 * Not `DOMParser`: it parses a whole document, so whitespace before the first
 * element (the server keeps the 1-3 leading spaces of an indented raw HTML
 * block) never reaches `body`, so the text drawn ends up shorter than the raw
 * `block.html` that search counts (`lib/search.ts`, `lib/renderedMerge.ts`,
 * docs/design.md §20, both parse it in a `<template>`), which shifts every
 * highlight and landing. Like `dangerouslySetInnerHTML`, a `<template>` parses
 * a fragment, so the text nodes (leading whitespace included) stay the same.
 */
function parseInTemplate(html: string): HTMLTemplateElement {
  const template = document.createElement('template');
  template.innerHTML = html;
  return template;
}

/**
 * Issue #229 d5/d6: a merged table's or list's HTML (`lib/renderedMerge.ts`'s
 * `mergedBlockHtml` — split and spliced from the server's own HTML, before
 * any of this) with each element's URLs resolved for ITS OWN side: inside a
 * unit tagged `data-merged-right` (a head unit, or one drawn once for both)
 * against `headCtx`, inside a `data-merged-left`-only one (a base unit)
 * against `baseCtx` — the innermost tagged unit decides, so a base item
 * nested in a list drawn once still resolves at base — and so does a merged
 * table's removed column's heading (`data-merged-removed`, base's cell in
 * head's header row, #252). Resolved on the parsed
 * merged DOM, so nothing downstream ever re-splits HTML this serialized.
 */
export function rewriteMergedHtml(html: string, baseCtx: MarkdownBlockUrlContext, headCtx: MarkdownBlockUrlContext): string {
  if (!html.includes(SENTINEL_MARKER)) return html;
  const template = parseInTemplate(html);
  rewriteMarkdownUrlsIn(template.content, template.content.ownerDocument, (el) => {
    // #252: a removed column's heading sits in head's header row but is base's.
    if (el.closest('[data-merged-removed]')) return baseCtx;
    const unit = el.closest('[data-merged-left], [data-merged-right]');
    return unit && !unit.hasAttribute('data-merged-right') ? baseCtx : headCtx;
  });
  return template.innerHTML;
}

/** {@link rewriteMarkdownBlockHtml}'s per-element pass (see its doc), over
 * `root`'s descendants — `doc` is the inert document they belong to (a
 * placeholder is built in it), `ctxOf` the context an element resolves
 * against (one for a whole block; per side in a merged one). */
function rewriteMarkdownUrlsIn(root: ParentNode, doc: Document, ctxOf: (el: Element) => MarkdownBlockUrlContext): void {
  const mapUrlFor = (ctx: MarkdownBlockUrlContext) => (url: string): string | null => {
    const target = classifyMarkdownUrl(url);
    if (target.kind === 'other') return isHttpOrHttpsAbsoluteUrl(url) ? url : null;
    if (target.kind === 'outside' || target.kind === 'invalid') return null;
    return resolveImageUrl(target, ctx);
  };

  root.querySelectorAll('img[srcset], source[srcset]').forEach((el) => {
    const value = el.getAttribute('srcset');
    if (value === null) return;
    const rewritten = rewriteSrcset(value, mapUrlFor(ctxOf(el)));
    if (rewritten === '') el.removeAttribute('srcset');
    else el.setAttribute('srcset', rewritten);
  });

  root.querySelectorAll('img[src]').forEach((el) => {
    const src = el.getAttribute('src');
    if (src === null) return;
    const ctx = ctxOf(el);
    const target = classifyMarkdownUrl(src);
    if (target.kind === 'other') return;
    const alt = el.getAttribute('alt') ?? '';
    const source = { alt, title: el.getAttribute('title') ?? '' };
    if (target.kind === 'invalid') {
      // Review n9: never resolved to a path at all (`![i]()`/`?tab=1`) —
      // distinct wording from `'outside'`.
      const info = brokenImageInfo(alt, null, 'invalid', ctx.t);
      el.replaceWith(buildBrokenImagePlaceholder(doc, ctx.brokenClassNames, info, src, source));
      return;
    }
    if (target.kind === 'repo') {
      if (target.isDir) {
        // Review n9: DOES resolve, to a real repo path — just not a file.
        // `'invalid'` with the actual directory path, not `'outside'`.
        const info = brokenImageInfo(alt, target.path, 'invalid', ctx.t);
        el.replaceWith(buildBrokenImagePlaceholder(doc, ctx.brokenClassNames, info, target.path, source));
        return;
      }
      const resolved = resolveImageUrl(target, ctx);
      if (resolved !== null) {
        el.setAttribute('data-serpiff-repo-path', target.path);
        el.setAttribute('src', resolved);
        return;
      }
      // `isSafeBlobUrl` rejected it — nothing to fetch.
    }
    const info = brokenImageInfo(alt, null, 'outside', ctx.t);
    // Only an outside target or a repo path `isSafeBlobUrl` rejected gets
    // here (an invalid one returned above). The rejected repo path is its
    // own key; an outside target's `src` is the server's: the fixed outside
    // sentinel, or the repo sentinel URL with its path when
    // `classifyMarkdownUrl` fell through to `outside` on an unsafe segment.
    el.replaceWith(buildBrokenImagePlaceholder(doc, ctx.brokenClassNames, info, target.kind === 'repo' ? target.path : src, source));
  });

  root.querySelectorAll('a[href]').forEach((el) => {
    const href = el.getAttribute('href');
    if (href === null) return;
    const target = classifyMarkdownUrl(href);
    if (target.kind === 'other') return;
    const resolvedHref = resolveMarkdownLinkHref(target, ctxOf(el));
    if (resolvedHref !== null) {
      el.setAttribute('href', resolvedHref);
      if (target.kind === 'repo') el.setAttribute(LINK_KEY_ATTR, `${target.path}${target.isDir ? '/' : ''}${target.fragment ?? ''}`);
    } else unwrapElement(el);
  });
}
