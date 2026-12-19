// Maps a file path to a Shiki language id: by exact file name (`go.mod`,
// `Makefile`, ...), then by extension, then by file-name prefix
// (`Dockerfile.prod`) — docs/design.md §2 "言語の決め方". Pure and
// dependency-free (besides the plain `api/types.ts` type import below —
// `lib/callsTree.ts` already does the same) so it's cheap to unit test and
// to call before the highlighter itself has loaded.

import type { LspLanguageStatus } from '../api/types';

/** Exact file names (case-sensitive; the part after the last `/`). Looked up
 * first, so `go.mod`'s `mod` and `CMakeLists.txt`'s `txt` are never read as
 * extensions. */
const FILENAME_TO_LANG: Record<string, string> = {
  'go.mod': 'gomod',
  'go.work': 'gomod',
  Makefile: 'make',
  makefile: 'make',
  GNUmakefile: 'make',
  Dockerfile: 'docker',
  Containerfile: 'docker',
  'CMakeLists.txt': 'cmake',
  justfile: 'just',
  Justfile: 'just',
  '.justfile': 'just',
};

/** File-name prefixes, looked up last (after the extension table, so
 * `Dockerfile.yaml` stays YAML while `Dockerfile.prod` is Docker). */
const PREFIX_TO_LANG: [prefix: string, lang: string][] = [
  ['Dockerfile.', 'docker'],
  ['Containerfile.', 'docker'],
];

const EXTENSION_TO_LANG: Record<string, string> = {
  go: 'go',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  md: 'markdown',
  markdown: 'markdown',
  rs: 'rust',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  java: 'java',
  cs: 'csharp',
  py: 'python',
  pyi: 'python',
  c: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  'c++': 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  hxx: 'cpp',
  'h++': 'cpp',
  ipp: 'cpp',
  inl: 'cpp',
  tpp: 'cpp',
  cppm: 'cpp',
  h: 'cpp',
  // `.PL` (Makefile.PL / Build.PL) is covered by the lookup's lowercasing.
  pl: 'perl',
  pm: 'perl',
  t: 'perl',
  psgi: 'perl',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  sql: 'sql',
  html: 'html',
  htm: 'html',
  css: 'css',
  mk: 'make',
  mak: 'make',
  dockerfile: 'docker',
  cmake: 'cmake',
  just: 'just',
};

/** Every language id [`langByExtension`] can return — `highlightLangLoaders.test.ts`
 * checks it against the worker's `LANG_LOADERS`. */
export function langIdsByPath(): Set<string> {
  return new Set([
    ...Object.values(FILENAME_TO_LANG),
    ...Object.values(EXTENSION_TO_LANG),
    ...PREFIX_TO_LANG.map(([, lang]) => lang),
  ]);
}

/** The language id for `path` (file name, then extension, then file-name
 * prefix), or `null` if unrecognized (the caller should render plain text in
 * that case). */
export function langByExtension(path: string): string | null {
  const base = path.split('/').pop() ?? path;
  const byName = Object.hasOwn(FILENAME_TO_LANG, base) ? FILENAME_TO_LANG[base] : undefined;
  if (byName) return byName;
  const dot = base.lastIndexOf('.');
  // `dot <= 0`: no extension, or a dotfile like ".gitignore".
  // `.C` is C++ by convention, not C (the server does not handle it either),
  // so the case-insensitive lookup below must not turn it into `c`.
  if (dot > 0 && base.slice(dot + 1) !== 'C') {
    const ext = base.slice(dot + 1).toLowerCase();
    if (Object.hasOwn(EXTENSION_TO_LANG, ext)) return EXTENSION_TO_LANG[ext];
  }
  for (const [prefix, lang] of PREFIX_TO_LANG) {
    if (base.startsWith(prefix)) return lang;
  }
  return null;
}

/**
 * Which LSP language (an `lsp/status` response's `languages` key, e.g.
 * `"go"`/`"typescript"`) a language server can be asked about `path` for —
 * hover (`SplitDiff.tsx`/`PeekPanel.tsx`'s own `hoverAllowed`), peek/
 * definition, and Calls (`CallsTree.tsx`'s `canQuery`/`callsEmptyMessage`'s
 * `rootLanguage`) all gate on this. `null` if no language matches, or
 * `languages` isn't loaded yet — the caller decides what "unknown" means
 * (docs/design.md §8: before `lsp/status` answers, these features stay off,
 * same as an unrecognized file).
 *
 * `languages` (not a second hardcoded extension list) is the single source
 * of truth — this reproduces the server's own match (`LspLanguage::matches`,
 * `crates/core/src/lsp.rs`) EXACTLY for every language in the table: a
 * case-sensitive suffix check against each `extensions` entry (Go: `.go`;
 * TypeScript: `.ts`/`.mts`/`.cts`/`.tsx` plus `.js`/`.jsx`/`.mjs`/`.cjs`
 * (Issue #332), `.d.ts` included for free as a `.ts` suffix). Deliberately
 * **not** `langByExtension(path) === id`, which
 * lowercases first and would treat `Main.GO` as Go while the server's
 * exact-case gate 422s it. This assumes every FUTURE language in the table
 * follows the same case-sensitive-suffix convention (`extensions` is
 * documented server-side as informational only, precisely because
 * `matches` could in principle diverge from it) — the same caveat
 * `isRustPath`/`isSwiftPath` below live under.
 */
export function lspLanguageForPath(
  path: string,
  languages: Record<string, Pick<LspLanguageStatus, 'extensions'>> | undefined,
): string | null {
  if (!languages) return null;
  for (const id of Object.keys(languages)) {
    if (languages[id].extensions.some((ext) => path.endsWith(`.${ext}`))) {
      return id;
    }
  }
  return null;
}

/**
 * Whether `path` is a Rust source file — exact-case `.rs`, same
 * case-sensitive-suffix philosophy as {@link lspLanguageForPath} (review fix
 * b8: Rust DOES have a language server, and IS in that table, since Issue
 * #164 — this function stays independent of it regardless, same as
 * {@link isKotlinPath}, since `decls.ts`'s `declLabel` needs this keyword
 * relabeling for every Rust file in the diff, not just ones a peek happens
 * to resolve through the language server): `serpiff_lang::rust`'s own
 * dispatch (and `crates/lang/src/rust.rs`'s module doc, "`.rs`
 * (case-sensitive, like Go)") only recognizes the lowercase extension, so
 * `decls.ts`'s `declLabel` (which needs to tell a Rust unit apart from a
 * Go/TypeScript one to know whether `func`/`var` get their Rust-specific
 * `fn`/`static` spelling) must agree, or it'd label a unit from a file
 * `serpiff_lang` never actually parsed as Rust.
 */
export function isRustPath(path: string): boolean {
  return path.endsWith('.rs');
}

/**
 * Whether `path` is a Kotlin source file — exact-case `.kt`/`.kts`, same
 * case-sensitive-suffix philosophy as {@link isRustPath}. Kotlin DOES now
 * have a language server entry in `lspLanguageForPath`'s table too (Issue
 * #245 stage 2, kotlin-lsp) — this function stays independent of that
 * table regardless, same as `isRustPath`, since `decls.ts`'s `declLabel`
 * needs this keyword relabeling for every Kotlin file in the diff, not just
 * ones a peek happens to resolve through the language server.
 * `serpiff_lang::is_kotlin_path` (`crates/lang/src/kotlin.rs`'s module
 * doc) only recognizes these lowercase extensions, so `declLabel` (which
 * needs to tell a Kotlin unit apart from any other language's to know
 * whether `func`/`const`/`type` get their Kotlin-specific `fun`/`val`/
 * `typealias` spelling) must agree, or it'd label a unit from a file
 * `serpiff_lang` never actually parsed as Kotlin.
 */
export function isKotlinPath(path: string): boolean {
  return path.endsWith('.kt') || path.endsWith('.kts');
}

/**
 * Whether `path` is a Swift source file — exact-case `.swift`, the same
 * case-sensitive-suffix rule as {@link isRustPath} and for the same reason:
 * it must agree with `serpiff_lang::is_swift_path` (the server only splits
 * a lowercase `.swift` into declarations), so `decls.ts`'s `declLabel`
 * (which spells a Swift `const` as `let`) never relabels a unit from a file
 * the server never parsed as Swift.
 */
export function isSwiftPath(path: string): boolean {
  return path.endsWith('.swift');
}

/**
 * Whether `path` is a C++ source file — the exact-case extension list of
 * `serpiff_lang::is_cpp_path` (`.cpp` / `.cc` / `.cxx` / `.c++` / `.hpp` /
 * `.hh` / `.hxx` / `.h++` / `.ipp` / `.inl` / `.tpp` / `.cppm` and `.h`),
 * same case-sensitive-suffix rule as {@link isRustPath} and for the same
 * reason: `decls.ts`'s `declLabel` spells a C++ `macro` unit name-only
 * (`TEST(Suite, Name)`), which must not leak onto a Rust or Swift `macro`.
 */
const CPP_EXTENSIONS = [
  '.cpp',
  '.cc',
  '.cxx',
  '.c++',
  '.hpp',
  '.hh',
  '.hxx',
  '.h++',
  '.ipp',
  '.inl',
  '.tpp',
  '.cppm',
  '.h',
];
export function isCppPath(path: string): boolean {
  return CPP_EXTENSIONS.some((ext) => path.endsWith(ext));
}

/**
 * Whether `path` is a C source file — `serpiff_lang::is_c_path` (`.c` only,
 * exact case; `.h` is C++ here, see {@link isCppPath}). A separate predicate
 * so {@link isCppPath} keeps meaning "the C++ extension list": `decls.ts`
 * uses both for the `macro` label rule (Issue #336).
 */
export function isCPath(path: string): boolean {
  return path.endsWith('.c');
}

/**
 * Whether `path` is a Perl source file — the exact-case extension list of
 * `serpiff_lang::is_perl_path` (`.pl` / `.pm` / `.t` / `.PL` / `.psgi`),
 * same case-sensitive-suffix rule as {@link isRustPath} and for the same
 * reason: `decls.ts`'s `declLabel` spells a Perl `func` as `sub f`, which
 * must not leak onto another language's `func`.
 */
const PERL_EXTENSIONS = ['.pl', '.pm', '.t', '.PL', '.psgi'];
export function isPerlPath(path: string): boolean {
  return PERL_EXTENSIONS.some((ext) => path.endsWith(ext));
}
