// GitHub URLs this app links out to (M4 "PR へのリンク", #72;
// `githubBlobUrl` added for Issue #109 a4) — pure string builders,
// deliberately not importing `RepoRecord`/`SessionKind` from `api/types.ts`
// so this stays usable from anywhere (including a plain unit test) without
// pulling in the API types module just to build a URL.

import { encodePathSegments } from './paths';

/**
 * `https://github.com/<owner>/<name>/pull/<number>` — the PR page a
 * `pull_request` session's `SessionKind.number` refers to. `repo` takes
 * just the two fields `RepoRecord` (`api/types.ts`) has under those names,
 * so a caller can hand over a full `RepoRecord` as-is.
 */
export function pullRequestUrl(repo: { owner: string; name: string }, number: number): string {
  return `https://github.com/${repo.owner}/${repo.name}/pull/${number}`;
}

/**
 * `https://github.com/<owner>/<name>/blob/<sha>/<path>` — where a resolved
 * in-repo relative link (or the link wrapping an image) in a rendered
 * Markdown FILE opens to, for a `pull_request` session
 * (`lib/markdownUrls.ts`'s `resolveMarkdownLinkHref`, Issue #109 a4,
 * docs/design.md §19 "ファイル内の相対 URL"). `path` goes through
 * `encodePathSegments` (same as `blobUrl` in `api/client.ts` — a literal
 * `/` stays a separator, every other character is percent-encoded), since
 * unlike a PR number a repo path can contain characters GitHub's own router
 * needs escaped (a space, `#`, non-ASCII) to not be misread — `#` in
 * particular would otherwise start a URL fragment instead of naming a file.
 */
export function githubBlobUrl(repo: { owner: string; name: string }, sha: string, path: string): string {
  return `https://github.com/${repo.owner}/${repo.name}/blob/${sha}/${encodePathSegments(path)}`;
}

/**
 * `https://github.com/<owner>/<name>/tree/<sha>/<path>` — the directory
 * page a resolved in-repo relative link opens to when it names a
 * DIRECTORY rather than a file (review n1: `docs/`, or a bare `/` for the
 * repo root) — `githubBlobUrl`'s sibling; same percent-encoding. `path ===
 * ''` (the repo root) omits the trailing `/path` segment entirely rather
 * than encoding an empty one, matching GitHub's own root tree URL shape.
 */
export function githubTreeUrl(repo: { owner: string; name: string }, sha: string, path: string): string {
  const base = `https://github.com/${repo.owner}/${repo.name}/tree/${sha}`;
  return path === '' ? base : `${base}/${encodePathSegments(path)}`;
}
