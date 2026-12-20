// Third-party license notices (docs/design.md §22 「依存のライセンス」).
//
// Pure functions only (no Node or DOM imports): `vite-plugin-licenses.ts`
// feeds them the npm packages that ended up in the bundle (from
// `rollup-plugin-license`) and the Rust crates (from `cargo-about`), and
// writes the resulting HTML to `web/dist/third-party-licenses.html` (English) and
// `third-party-licenses.ja.html` (Japanese; docs/design.md §44).
import { translator } from '../i18n/translate.ts'
import type { Lang, T } from '../i18n/translate.ts'

export type PackageKind = 'rust' | 'npm' | 'font'

export interface LicensedPackage {
  name: string
  version: string
  kind: PackageKind
  /** Upstream source URL (http/https), or `null` when none could be derived. */
  repository: string | null
  /** The package's NOTICE file, when it ships one (shown after the license text). */
  notice?: string
  /** Shown next to the name, e.g. which package this one is bundled inside. */
  note?: string
}

/** Packages that share one license and one license text. */
export interface LicenseGroup {
  /** SPDX id of the license that was chosen (`MIT`, `MPL-2.0`, ...). */
  id: string
  name: string
  text: string
  packages: LicensedPackage[]
}

// -- license expressions ----------------------------------------------------

export class DisallowedLicenseError extends Error {}

/** GPL / LGPL / AGPL are never shipped (§22). */
function isStrongCopyleft(id: string): boolean {
  return /GPL/i.test(id)
}

/** MPL / EPL are weak copyleft: they need an upstream source offer (MPL-2.0 §3.2, EPL-2.0 §3.1). */
export function needsSourceOffer(licenseId: string): boolean {
  return /\b(MPL|EPL)-/i.test(licenseId)
}

/** Fails if any group is GPL / LGPL / AGPL. */
export function assertNoStrongCopyleft(groups: readonly LicenseGroup[]): void {
  for (const g of groups) {
    if (isStrongCopyleft(g.id)) {
      const who = g.packages.map((p) => `${p.name}@${p.version}`).join(', ')
      throw new DisallowedLicenseError(`${g.id} is not allowed: ${who}`)
    }
  }
}

type Expr =
  | { op: 'id'; id: string }
  | { op: 'and' | 'or'; terms: Expr[] }

/** Tokens: `(`, `)` and everything else split on whitespace. */
function parseExpression(expression: string): Expr {
  const tokens = expression.match(/\(|\)|[^\s()]+/g) ?? []
  let pos = 0
  const fail = (why: string): never => {
    throw new DisallowedLicenseError(`cannot parse license "${expression}": ${why}`)
  }
  const keyword = (word: 'AND' | 'OR' | 'WITH') => tokens[pos]?.toUpperCase() === word
  // or := and (OR and)*      and := atom (AND atom)*
  const parseOr = (): Expr => {
    const terms = [parseAnd()]
    while (keyword('OR')) {
      pos++
      terms.push(parseAnd())
    }
    return terms.length === 1 ? terms[0] : { op: 'or', terms }
  }
  const parseAnd = (): Expr => {
    const terms = [parseAtom()]
    while (keyword('AND')) {
      pos++
      terms.push(parseAtom())
    }
    return terms.length === 1 ? terms[0] : { op: 'and', terms }
  }
  const parseAtom = (): Expr => {
    const token = tokens[pos++]
    if (token === undefined) return fail('unexpected end')
    if (token === '(') {
      const inner = parseOr()
      if (tokens[pos++] !== ')') return fail('missing ")"')
      return inner
    }
    if (token === ')' || ['AND', 'OR', 'WITH'].includes(token.toUpperCase())) {
      return fail(`unexpected "${token}"`)
    }
    let id = token
    if (keyword('WITH')) {
      pos++
      const exception = tokens[pos++]
      if (
        exception === undefined ||
        exception === '(' ||
        exception === ')' ||
        ['AND', 'OR', 'WITH'].includes(exception.toUpperCase())
      ) {
        return fail('"WITH" needs an exception')
      }
      id = `${token} WITH ${exception}`
    }
    return { op: 'id', id }
  }
  const expr = parseOr()
  if (pos < tokens.length) fail(`unexpected "${tokens[pos]}"`)
  return expr
}

/** The license an id is judged by: `Apache-2.0 WITH LLVM-exception` counts as `Apache-2.0`. */
function baseId(id: string): string {
  return id.split(/\s+WITH\s+/i)[0]
}

/**
 * The licenses a package is distributed under, as a list that is ANDed:
 * every term of an `AND` is taken (one that is not allowed fails it), and an
 * `OR` takes its most permissive allowed branch (fewest MPL / EPL, then the
 * first listed), so `MPL-2.0 OR Apache-2.0` is just Apache-2.0 and needs no
 * source offer. `null` when nothing in the expression is allowed.
 */
function resolve(expr: Expr, allowed: ReadonlyMap<string, string>): string[] | null {
  if (expr.op === 'id') {
    if (isStrongCopyleft(expr.id)) return null
    const canonical = allowed.get(baseId(expr.id).toUpperCase())
    if (canonical === undefined) return null
    const exception = expr.id.split(/\s+WITH\s+/i)[1]
    return [exception === undefined ? canonical : `${canonical} WITH ${exception}`]
  }
  if (expr.op === 'and') {
    const all: string[] = []
    for (const term of expr.terms) {
      const r = resolve(term, allowed)
      if (!r) return null
      for (const id of r) if (!all.includes(id)) all.push(id)
    }
    return all
  }
  let best: string[] | null = null
  const weak = (ids: string[]) => ids.filter(needsSourceOffer).length
  for (const term of expr.terms) {
    const r = resolve(term, allowed)
    if (r && (!best || weak(r) < weak(best))) best = r
  }
  return best
}

function idsOf(expr: Expr): string[] {
  return expr.op === 'id' ? [expr.id] : expr.terms.flatMap(idsOf)
}

/**
 * The license(s) `expression` is distributed under, joined with ` AND `
 * (see `resolve`), spelled as in `allowed` (upper case id -> canonical
 * spelling, so `mit` becomes `MIT`). Throws when no combination is made of
 * `allowed` ids (compared case-insensitively), naming the ids that are not.
 */
export function chooseLicense(expression: string, allowed: ReadonlyMap<string, string>): string {
  const expr = parseExpression(expression)
  const chosen = resolve(expr, allowed)
  if (!chosen) {
    const bad = [...new Set(idsOf(expr).filter((id) => isStrongCopyleft(id) || !allowed.has(baseId(id).toUpperCase())))]
    throw new DisallowedLicenseError(`license "${expression}" is not allowed (not on the list: ${bad.join(', ')})`)
  }
  return chosen.join(' AND ')
}

// -- repository URLs --------------------------------------------------------

/** An `http(s)` URL from a `package.json` `repository` value, or `null`. */
export function normalizeRepositoryUrl(
  repository: string | { url?: string } | null | undefined,
): string | null {
  let url = typeof repository === 'string' ? repository : repository?.url
  if (!url) return null
  url = url.trim()
  const shorthand = /^(github|gitlab|bitbucket):(.+)$/.exec(url)
  if (shorthand) {
    const host = { github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org' }[
      shorthand[1] as 'github' | 'gitlab' | 'bitbucket'
    ]
    url = `https://${host}/${shorthand[2]}`
  } else if (/^[\w.-]+\/[\w.-]+$/.test(url)) {
    url = `https://github.com/${url}` // npm's bare `user/repo`
  }
  url = url
    .replace(/^git\+/, '')
    .replace(/^git:\/\//, 'https://')
    .replace(/^ssh:\/\/git@/, 'https://')
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/\.git(#.*)?$/, '')
  return /^https?:\/\//i.test(url) ? url : null
}

// -- npm (rollup-plugin-license) ---------------------------------------------

/**
 * The licenses an npm package may be distributed under (upper case SPDX id
 * -> canonical spelling). The same idea as `accepted` in `about.toml`: an id
 * that is not here stops the build and has to be looked at (docs/design.md
 * §22). The weak copyleft ones (MPL-2.0, EPL-2.0) are used unmodified with
 * a source offer; EPL-2.0 is needed by `elkjs`.
 */
export const NPM_ALLOWED_LICENSES: ReadonlyMap<string, string> = new Map(
  ['MIT', 'ISC', 'Apache-2.0', 'BSD-3-Clause', 'MPL-2.0', 'EPL-2.0'].map((id) => [id.toUpperCase(), id]),
)

/** The subset of `rollup-plugin-license`'s `Dependency` that is used here. */
export interface NpmDependency {
  name: string | null
  version: string | null
  license: string | null
  licenseText: string | null
  noticeText: string | null
  repository: string | { url?: string } | null
  note?: string
}

/** What a `name@version` needs when its `package.json` or package files fall short. */
export interface NpmOverride {
  /** For a package whose `package.json` has no `license` field. */
  license?: string
  /** For a package that ships no license file (the text of its upstream's license). */
  licenseText?: string
}

/**
 * Groups the bundled npm packages by chosen license and license text. Fails
 * on a license that is not on `allowed`, on a package with no license field
 * or no license file (add them to `overrides` after checking upstream).
 */
export function groupNpm(
  dependencies: readonly NpmDependency[],
  overrides: Readonly<Record<string, NpmOverride>> = {},
  allowed: ReadonlyMap<string, string> = NPM_ALLOWED_LICENSES,
): LicenseGroup[] {
  const groups = new Map<string, LicenseGroup>()
  for (const dep of dependencies) {
    if (!dep.name) continue
    const who = `${dep.name}@${dep.version}`
    const override = overrides[who]
    const license = dep.license ?? override?.license
    if (!license) {
      throw new DisallowedLicenseError(
        `${who}: no license field (check its license file, then add it to NPM_OVERRIDES)`,
      )
    }
    const text = (dep.licenseText ?? override?.licenseText)?.trim()
    if (!text) {
      throw new DisallowedLicenseError(
        `${who}: no license file (find the license text upstream and add it to NPM_OVERRIDES)`,
      )
    }
    const id = chooseLicense(license, allowed)
    addPackage(groups, id, id, text, {
      name: dep.name,
      version: dep.version ?? '',
      kind: 'npm',
      repository: normalizeRepositoryUrl(dep.repository),
      ...(dep.noticeText?.trim() ? { notice: dep.noticeText.trim() } : {}),
      ...(dep.note ? { note: dep.note } : {}),
    })
  }
  return [...groups.values()]
}

/**
 * A package whose code is inlined into another package's `dist` (so no
 * module of it is seen by `rollup-plugin-license`). Listed by hand in
 * `licenses/inlined-packages.json`, with the license text kept next to it.
 */
export interface InlinedPackage {
  name: string
  version: string
  license: string
  repository: string
  licenseText: string
  /** `name@version` of the bundled package it is inlined into. */
  inlinedBy: string
}

/**
 * The inlined packages that belong in the notices: those whose `inlinedBy`
 * package is in the bundle. Fails when that package is bundled in another
 * version than the list was made for, since what it inlines may differ.
 */
export function inlinedAsNpm(
  entries: readonly InlinedPackage[],
  bundled: readonly NpmDependency[],
): NpmDependency[] {
  const out: NpmDependency[] = []
  for (const e of entries) {
    const at = e.inlinedBy.lastIndexOf('@')
    const parent = e.inlinedBy.slice(0, at)
    const versions = bundled.filter((d) => d.name === parent).map((d) => d.version)
    if (versions.length === 0) continue
    if (!versions.includes(e.inlinedBy.slice(at + 1))) {
      throw new DisallowedLicenseError(
        `${parent} is bundled as ${versions.join(', ')} but licenses/inlined-packages.json was made for ${e.inlinedBy}: check what it inlines and update the list`,
      )
    }
    out.push({
      name: e.name,
      version: e.version,
      license: e.license,
      licenseText: e.licenseText,
      noticeText: null,
      repository: e.repository,
      note: `bundled inside ${e.inlinedBy}`,
    })
  }
  return out
}

/** A package that an esbuild-built dist names in a `// ...node_modules/...` comment. */
export interface InlineMarker {
  name: string
  /** From a pnpm path `.pnpm/<name>@<version>/node_modules/`, when there is one. */
  version: string | null
}

/**
 * The packages whose code esbuild left a marker for in `code`: a comment line
 * `// (../)*node_modules/(.pnpm/<x>/node_modules/)?<name>(/...)`. Used to find
 * packages that were bundled into a dist before (so `rollup-plugin-license`
 * never sees them). A pnpm directory `<name>@<version>[_peers]` gives the
 * version. Packages bundled by webpack leave no such marker.
 */
export function findInlineMarkers(code: string): InlineMarker[] {
  const found = new Map<string, InlineMarker>()
  const re =
    /^[ \t]*\/\/ (?:\.\.\/)*node_modules\/(?:\.pnpm\/([^/\s]+)\/node_modules\/)?(@[\w.~-]+\/[\w.~-]+|[\w.~-]+)/gm
  for (const m of code.matchAll(re)) {
    const name = m[2]
    let version: string | null = null
    if (m[1]) {
      // `@scope+name@1.2.3_peer@4` / `name@1.2.3` / `name@1.2.3(peer@4)`
      const v = /@(\d[^_(\s]*)/.exec(m[1].slice(1))
      version = v ? v[1] : null
    }
    const key = `${name}@${version ?? ''}`
    if (!found.has(key)) found.set(key, { name, version })
  }
  return [...found.values()]
}

/**
 * The markers whose package is not in `known` (the bundled and the listed
 * inlined packages): by `name@version`, or by name alone when the marker has
 * no version.
 */
export function unlistedMarkers(
  markers: readonly InlineMarker[],
  known: readonly { name: string | null; version: string | null }[],
): InlineMarker[] {
  return markers.filter(
    (m) => !known.some((k) => k.name === m.name && (m.version === null || k.version === m.version)),
  )
}

// -- Rust (cargo-about --format json) ---------------------------------------

/** The subset of `cargo about generate --format json` that is used here. */
export interface CargoAboutOutput {
  licenses: {
    id: string
    name: string
    text: string
    used_by: {
      crate: {
        name: string
        version: string
        repository?: string | null
        /** Added by `prepare-rust-licenses.mjs` when the crate ships a NOTICE file. */
        notice?: string
      }
    }[]
  }[]
}

/**
 * Merges the outputs of several `cargo about` runs (one per shipped binary)
 * into groups, de-duplicating a crate that several of them use.
 */
export function groupRust(outputs: readonly CargoAboutOutput[]): LicenseGroup[] {
  const groups = new Map<string, LicenseGroup>()
  for (const output of outputs) {
    for (const lic of output.licenses) {
      for (const { crate } of lic.used_by) {
        addPackage(groups, lic.id, lic.name, lic.text, {
          name: crate.name,
          version: crate.version,
          kind: 'rust',
          repository: normalizeRepositoryUrl(crate.repository),
          ...(crate.notice?.trim() ? { notice: crate.notice.trim() } : {}),
        })
      }
    }
  }
  return [...groups.values()]
}

// -- merging ------------------------------------------------------------------

function addPackage(
  groups: Map<string, LicenseGroup>,
  id: string,
  name: string,
  text: string,
  pkg: LicensedPackage,
): void {
  const key = `${id}\u0000${text}`
  let group = groups.get(key)
  if (!group) {
    group = { id, name, text, packages: [] }
    groups.set(key, group)
  }
  if (!group.packages.some((p) => p.kind === pkg.kind && p.name === pkg.name && p.version === pkg.version)) {
    group.packages.push(pkg)
  }
}

/** Combines groups from several sources (same license and text become one group). */
export function mergeGroups(...sources: readonly (readonly LicenseGroup[])[]): LicenseGroup[] {
  const groups = new Map<string, LicenseGroup>()
  for (const source of sources) {
    for (const g of source) {
      for (const p of g.packages) addPackage(groups, g.id, g.name, g.text, p)
    }
  }
  // One display name per id (cargo-about's full name beats a bare SPDX id).
  const names = new Map<string, string>()
  for (const g of groups.values()) {
    if (!names.has(g.id) || names.get(g.id) === g.id) names.set(g.id, g.name)
  }
  return [...groups.values()]
    .map((g) => ({
      ...g,
      name: names.get(g.id) ?? g.name,
      packages: [...g.packages].sort(
        (a, b) =>
          a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
      ),
    }))
    .sort((a, b) => a.id.localeCompare(b.id) || b.packages.length - a.packages.length)
}

/** Where to point to for the source of a package that has no repository URL. */
export function fallbackSourceUrl(pkg: LicensedPackage): string | null {
  const name = encodeURIComponent(pkg.name)
  const version = encodeURIComponent(pkg.version)
  if (pkg.kind === 'rust') return `https://crates.io/crates/${name}/${version}`
  if (pkg.kind === 'npm') return `https://www.npmjs.com/package/${pkg.name}/v/${version}`
  return null
}

// -- HTML ---------------------------------------------------------------------

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function link(url: string): string {
  const u = escapeHtml(url)
  return `<a href="${u}" rel="noopener noreferrer">${u}</a>`
}

function renderPackage(pkg: LicensedPackage, offerSource: boolean, t: T, lang: Lang): string {
  const version = pkg.version ? ` <span class="ver">${escapeHtml(pkg.version)}</span>` : ''
  const kind = `<span class="kind">${pkg.kind}</span>`
  let source = ''
  if (offerSource) {
    const url = pkg.repository ?? fallbackSourceUrl(pkg)
    source = url ? `<div class="source"><strong>${escapeHtml(t('licenses.source'))}</strong>${lang === 'ja' ? '' : ' '}${link(url)}</div>` : ''
  } else if (pkg.repository) {
    source = `<div class="repo">${link(pkg.repository)}</div>`
  }
  const note = pkg.note ? ` <span class="ver">(${escapeHtml(pkg.note)})</span>` : ''
  return `<li><span class="pkg">${escapeHtml(pkg.name)}</span>${version} ${kind}${note}${source}</li>`
}

/** The NOTICE files of a group's packages, after its license text. */
function renderNotices(g: LicenseGroup, t: T): string {
  const notices = g.packages.filter((p) => p.notice)
  if (notices.length === 0) return ''
  const body = notices
    .map((p) => `${p.name} ${p.version}\n\n${p.notice}`)
    .join('\n\n----\n\n')
  return `\n<details><summary>${escapeHtml(t('licenses.notices'))}</summary><pre>${escapeHtml(body)}</pre></details>`
}

export interface RenderInput {
  groups: readonly LicenseGroup[]
  /** `false` when the Rust crates were not generated (a plain `npm run build`). */
  rustIncluded: boolean
  /** The page's language (docs/design.md §44); `en` when omitted. */
  lang?: Lang
}

const STYLE = `
:root { color-scheme: light dark; --bg: #fff; --fg: #1f2328; --muted: #656d76; --line: #d0d7de; --code: #f6f8fa; --link: #0969da; --note: #fff8c5; }
@media (prefers-color-scheme: dark) { :root { --bg: #0d1117; --fg: #e6edf3; --muted: #8b949e; --line: #30363d; --code: #161b22; --link: #58a6ff; --note: #3d2e00; } }
body { margin: 0 auto; max-width: 56rem; padding: 1.5rem 1rem 4rem; background: var(--bg); color: var(--fg); font: 14px/1.5 system-ui, sans-serif; }
h1 { font-size: 1.5rem; margin: 0 0 .5rem; }
h2 { font-size: 1.1rem; margin: 2rem 0 .5rem; padding-bottom: .25rem; border-bottom: 1px solid var(--line); }
a { color: var(--link); word-break: break-all; }
.muted { color: var(--muted); }
.note { background: var(--note); padding: .5rem .75rem; border-radius: 6px; }
ul { margin: .5rem 0; padding-left: 1.25rem; columns: 2 16rem; }
li { break-inside: avoid; margin-bottom: .25rem; }
.ver, .kind { color: var(--muted); font-size: .85em; }
.source { font-size: .9em; }
.repo { font-size: .8em; }
details { margin: .5rem 0 1.25rem; }
summary { cursor: pointer; color: var(--muted); }
pre { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--code); border: 1px solid var(--line); border-radius: 6px; padding: .75rem; font: 12px/1.45 ui-monospace, monospace; }
`

/** The whole self-contained page (no external loads); every text is escaped. */
export function renderLicensesHtml({ groups, rustIncluded, lang = 'en' }: RenderInput): string {
  const t = translator(lang)
  const dot = t('common.dotSeparator')
  // The space before the dot stays outside the span (en ' · '; ja '・' has none, §44 no spaces around Japanese).
  const dotLead = dot.slice(0, dot.length - dot.trimStart().length)
  // A package under `A AND B` sits in one group per license text: count it once.
  const count = (kind: PackageKind) =>
    new Set(
      groups.flatMap((g) =>
        g.packages.filter((p) => p.kind === kind).map((p) => `${p.name}@${p.version}`),
      ),
    ).size
  const summary = [
    rustIncluded ? t('licenses.summary.rust', { n: count('rust') }) : null,
    t('licenses.summary.npm', { n: count('npm') }),
    count('font') > 0 ? t('licenses.summary.fonts', { n: count('font') }) : null,
  ]
    .filter(Boolean)
    .join(dot)

  const rustNote = rustIncluded
    ? ''
    : '<p class="note">The Rust crates are not listed here: they are generated by <code>make app-build</code> (with <code>cargo-about</code>), not by a plain <code>npm run build</code>.</p>'

  const sections = groups
    .map((g) => {
      const offer = needsSourceOffer(g.id)
      const names = t('licenses.group.packages', { n: g.packages.length })
      const title = g.name === g.id ? g.id : `${g.name} (${g.id})`
      return `<section>
<h2>${escapeHtml(title)}${dotLead}<span class="muted">${escapeHtml(dot.trimStart())}${escapeHtml(names)}</span></h2>
<ul>
${g.packages.map((p) => renderPackage(p, offer, t, lang)).join('\n')}
</ul>
<details><summary>${escapeHtml(t('licenses.licenseText'))}</summary><pre>${escapeHtml(g.text.trim())}</pre></details>${renderNotices(g, t)}
</section>`
    })
    .join('\n')

  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(t('licenses.title'))}</title>
<style>${STYLE}</style>
</head>
<body>
<h1>${escapeHtml(t('licenses.title'))}</h1>
<p class="muted">${escapeHtml(t('licenses.intro', { summary }))}</p>
${rustNote}
${sections}
</body>
</html>
`
}
