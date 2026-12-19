// Pure helper for building `*path` wildcard URLs against the server's
// `/api/sessions/:id/diff/*path` and `/api/sessions/:id/state/*path` routes.
//
// A file path contains literal `/` characters that must stay as path
// separators (so the server sees the same multi-segment `*path`), but each
// individual segment must still be percent-encoded (spaces, `#`, `%`, non-
// ASCII, ...). `encodeURIComponent` on the whole path would also encode the
// separating `/`, which is wrong here.

/** Encodes a file path for use as a `*path` URL segment: split on `/`,
 * `encodeURIComponent` each piece, rejoin with `/`. */
export function encodePathSegments(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/** Whether `path` is a Markdown file — M4 "Markdown" k3 (#37, docs/design.md
 * §19 "レンダー差分"): gates the rendered/raw toggle and the rendered-
 * diff fetch (`FileDiffSection.tsx`). Case-sensitive `.md`/`.markdown`,
 * mirroring the server's own `serpiff_core::markdown::is_markdown` exactly
 * (NOT `crates/lang`'s `is_supported`, which also answers `true` for `.go`)
 * — kept here as the one place the web side checks this, same convention
 * as `encodePathSegments` above. */
export function isMarkdownPath(path: string): boolean {
  return path.endsWith('.md') || path.endsWith('.markdown');
}

/** Whether a file's diff is drawn as the rendered Markdown view (`RenderedDiff`, no virtualized grid) rather than rows:
 * the session-wide rendered toggle is on, the file is Markdown and it is not an unforced `too_large` one. */
export function isRenderedMarkdownView(path: string, renderedMode: boolean, tooLarge: boolean): boolean {
  return renderedMode && isMarkdownPath(path) && !tooLarge;
}

/** Whether `path` is an SVG file (#108, "差分で画像ファイルを画像として表示する"):
 * gates the rendered/raw toggle `FileHeader.tsx` shows for an SVG
 * (visually identical to Markdown's own toggle above, but a SEPARATE
 * `store.ts` setting — `svgRendered`, default raw) and which branch
 * `FileDiffSection.tsx`'s `FileDiffBody` renders once a file's diff is in:
 * `ImageDiff` when this is true and the toggle is on, the ordinary raw
 * line diff otherwise. Case-INSENSITIVE, unlike `isMarkdownPath` above —
 * this only has to single SVG out from the server's own image-extension
 * allow-list (png/jpg/jpeg/gif/webp/svg/avif/ico/bmp — `FileEntry.image`/
 * `FileDiff.image` is non-null for any of them), not match a specific
 * server-side text-file check the way Markdown's does. */
export function isSvgPath(path: string): boolean {
  return path.toLowerCase().endsWith('.svg');
}

/** Storybook CSF extensions this app understands — mirrors
 * `serpiff_core::storybook::CSF_EXTENSIONS` exactly (`.mdx` story files are
 * out of scope, docs/design.md §21). */
const STORY_EXTENSIONS = ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts'];

/** Whether `path` is a Storybook CSF story file (Issue #161, docs/design.md
 * §21 "対象の story ファイル"): its filename contains `.stories.` and its
 * extension is one of `STORY_EXTENSIONS` — gates `FileHeader`'s `Stories`
 * toggle. Mirrors `serpiff_core::storybook::is_story_file` exactly (case-
 * sensitive, same as that Rust function — neither lowercases anything). */
export function isStoryFilePath(path: string): boolean {
  const filename = path.slice(path.lastIndexOf('/') + 1);
  const dot = filename.lastIndexOf('.');
  if (dot === -1) return false; // no `.` at all — mirrors Rust's `rsplit_once` returning `None`.
  const stem = filename.slice(0, dot);
  const ext = filename.slice(dot + 1);
  return stem.includes('.stories') && STORY_EXTENSIONS.includes(ext);
}

/** The last `n` `/`-separated segments of `path`, rejoined — used by
 * `CallsTree`'s dimmed path label (docs/design.md §12: "薄いパス（末尾 2
 * セグメント）"). Returns `path` unchanged when it has
 * FEWER segments than `n` (nothing to trim); for `n <= 0` this returns
 * `''` (zero segments kept) regardless of `path`, same as slicing an array
 * down to a non-positive length would. */
export function lastSegments(path: string, n: number): string {
  const parts = path.split('/');
  return parts.slice(Math.max(0, parts.length - n)).join('/');
}
