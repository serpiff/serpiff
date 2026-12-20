import { describe, expect, it } from 'vitest'
import {
  type CargoAboutOutput,
  type InlinedPackage,
  type LicenseGroup,
  type LicensedPackage,
  DisallowedLicenseError,
  NPM_ALLOWED_LICENSES,
  assertNoStrongCopyleft,
  chooseLicense,
  escapeHtml,
  findInlineMarkers,
  groupNpm,
  groupRust,
  inlinedAsNpm,
  mergeGroups,
  needsSourceOffer,
  normalizeRepositoryUrl,
  unlistedMarkers,
  renderLicensesHtml,
} from './model.ts'

const npm = (name: string, license: string | null, extra = {}) => ({
  name,
  version: '1.0.0',
  license,
  licenseText: `${name} license`,
  noticeText: null,
  repository: null,
  ...extra,
})

const ALLOWED = NPM_ALLOWED_LICENSES
const choose = (expression: string) => chooseLicense(expression, ALLOWED)

describe('chooseLicense', () => {
  it('takes a plain id as is', () => {
    expect(choose('MIT')).toBe('MIT')
    expect(choose('(MIT)')).toBe('MIT')
  })

  it('prefers a permissive alternative of an OR over MPL / EPL', () => {
    expect(choose('(MPL-2.0 OR Apache-2.0)')).toBe('Apache-2.0')
    expect(needsSourceOffer(choose('(MPL-2.0 OR Apache-2.0)'))).toBe(false)
  })

  it('takes the first of equally permissive alternatives', () => {
    expect(choose('Apache-2.0 OR MIT')).toBe('Apache-2.0')
    expect(choose('MIT OR Apache-2.0')).toBe('MIT')
  })

  it('picks the permissive side when a GPL alternative is on offer', () => {
    expect(choose('MIT OR Apache-2.0 OR LGPL-2.1-or-later')).toBe('MIT')
    expect(choose('GPL-3.0-only OR MIT')).toBe('MIT')
    expect(choose('(MIT) OR (GPL-2.0)')).toBe('MIT')
  })

  it('keeps MPL-2.0 when it is the only allowed choice', () => {
    expect(choose('MPL-2.0 OR GPL-2.0-or-later')).toBe('MPL-2.0')
  })

  it('takes every term of an AND, so a GPL term fails the whole', () => {
    expect(() => choose('LGPL-2.1 AND (MIT OR Apache-2.0)')).toThrow(DisallowedLicenseError)
    expect(() => choose('MIT AND GPL-3.0')).toThrow(DisallowedLicenseError)
  })

  it('keeps the MPL term of an AND (so the source offer is not lost)', () => {
    const chosen = choose('(MIT OR Apache-2.0) AND MPL-2.0')
    expect(chosen).toBe('MIT AND MPL-2.0')
    expect(needsSourceOffer(chosen)).toBe(true)
  })

  it('resolves each OR inside an AND on its own', () => {
    expect(choose('(MIT OR GPL-3.0) AND (BSD-3-Clause OR LGPL-2.1)')).toBe('MIT AND BSD-3-Clause')
  })

  it('binds AND tighter than OR', () => {
    expect(choose('MIT AND ISC OR GPL-3.0')).toBe('MIT AND ISC')
    expect(choose('GPL-3.0 AND MIT OR ISC')).toBe('ISC')
  })

  it('judges `WITH` by the license on its left', () => {
    expect(choose('Apache-2.0 WITH LLVM-exception')).toBe('Apache-2.0 WITH LLVM-exception')
    expect(() => choose('GPL-2.0 WITH Classpath-exception-2.0')).toThrow(DisallowedLicenseError)
  })

  it('returns the canonical spelling of an id', () => {
    expect(choose('mit or isc')).toBe('MIT')
    expect(choose('apache-2.0 and bsd-3-clause')).toBe('Apache-2.0 AND BSD-3-Clause')
    expect(choose('apache-2.0 WITH LLVM-exception')).toBe('Apache-2.0 WITH LLVM-exception')
  })

  it('fails when WITH is followed by an operator, a parenthesis or nothing', () => {
    for (const l of ['MIT WITH OR ISC', 'MIT WITH AND ISC', 'MIT WITH WITH X', 'MIT WITH (ISC)', '(MIT WITH)', 'MIT WITH']) {
      expect(() => choose(l)).toThrow(/parse/)
    }
  })

  it('allows MPL-2.0 with a source offer, but prefers Apache-2.0 of dompurify', () => {
    expect(choose('MPL-2.0')).toBe('MPL-2.0')
    expect(needsSourceOffer(choose('MPL-2.0'))).toBe(true)
    expect(choose('(MPL-2.0 OR Apache-2.0)')).toBe('Apache-2.0')
    const groups = groupNpm([npm('a', 'MPL-2.0', { repository: 'https://github.com/x/a' }), npm('dompurify', '(MPL-2.0 OR Apache-2.0)')])
    const html = renderLicensesHtml({ groups, rustIncluded: false })
    expect(groups.map((g) => g.id).sort()).toEqual(['Apache-2.0', 'MPL-2.0'])
    expect(html).toContain('<strong>Source:</strong> <a href="https://github.com/x/a"')
    expect(html.match(/<strong>Source:<\/strong>/g)).toHaveLength(1)
  })

  it('rejects GPL / LGPL / AGPL when nothing else is offered', () => {
    for (const l of ['GPL-3.0', 'LGPL-2.1-or-later', 'AGPL-3.0-only', 'GPL-2.0 OR LGPL-3.0']) {
      expect(() => choose(l)).toThrow(DisallowedLicenseError)
    }
  })

  it('stops on an id that is not on the list and names it', () => {
    for (const l of ['CDDL-1.0', 'EUPL-1.2', 'MS-RL', 'SEE LICENSE IN LICENSE.md', 'UNLICENSED']) {
      expect(() => choose(l)).toThrow(DisallowedLicenseError)
    }
    expect(() => choose('CDDL-1.0 OR EUPL-1.2')).toThrow(/CDDL-1\.0, EUPL-1\.2/)
  })

  it('compares ids case-insensitively and reports a malformed expression', () => {
    expect(() => choose('mit WITH')).toThrow(/parse/)
    expect(() => choose('(MIT')).toThrow(/parse/)
    expect(() => choose('MIT OR')).toThrow(/parse/)
    expect(() => choose('MIT) OR (ISC')).toThrow(/parse/)
  })
})

describe('findInlineMarkers', () => {
  it('reads esbuild markers of pnpm and plain node_modules paths', () => {
    const code = [
      'var a = 1;',
      '// ../../node_modules/.pnpm/vscode-uri@3.1.0/node_modules/vscode-uri/lib/esm/index.mjs',
      '// ../../node_modules/.pnpm/@scope+pkg@1.2.3_peer@4.0.0/node_modules/@scope/pkg/index.js',
      '// ../../node_modules/.pnpm/lodash-es@4.17.23/node_modules/lodash-es/_baseGet.js',
      '// ../../node_modules/.pnpm/lodash-es@4.17.23/node_modules/lodash-es/get.js',
      '// node_modules/plain/index.js',
      '// ../node_modules/@a/b/x.js',
      '// src/not-a-package.ts',
      'const s = "// ../node_modules/in-a-string/x.js"',
    ].join('\n')
    expect(findInlineMarkers(code)).toEqual([
      { name: 'vscode-uri', version: '3.1.0' },
      { name: '@scope/pkg', version: '1.2.3' },
      { name: 'lodash-es', version: '4.17.23' },
      { name: 'plain', version: null },
      { name: '@a/b', version: null },
    ])
  })

  it('reads the version of a pnpm directory with parenthesized peers', () => {
    expect(findInlineMarkers('// ../../node_modules/.pnpm/d@2.0.0(react@18)/node_modules/d/index.js')).toEqual([
      { name: 'd', version: '2.0.0' },
    ])
  })

  it('finds nothing in ordinary code', () => {
    expect(findInlineMarkers('// a comment about node_modules\nexport {}')).toEqual([])
  })
})

describe('unlistedMarkers', () => {
  const known = [
    { name: 'langium', version: '4.2.1' },
    { name: 'plain', version: '2.0.0' },
  ]
  it('keeps the markers that no known package matches', () => {
    expect(
      unlistedMarkers(
        [
          { name: 'langium', version: '4.2.1' },
          { name: 'langium', version: '4.3.0' },
          { name: 'plain', version: null },
          { name: 'vscode-uri', version: '3.1.0' },
        ],
        known,
      ),
    ).toEqual([
      { name: 'langium', version: '4.3.0' },
      { name: 'vscode-uri', version: '3.1.0' },
    ])
  })
})

describe('groupNpm', () => {
  const allowed = NPM_ALLOWED_LICENSES

  it('allows the ids the bundle needs and EPL-2.0, but not other copyleft', () => {
    expect(groupNpm([npm('a', 'EPL-2.0')], {}, allowed)[0].id).toBe('EPL-2.0')
    for (const l of ['CDDL-1.0', 'EUPL-1.2', 'MS-RL', 'GPL-3.0']) {
      expect(() => groupNpm([npm('x', l)], {}, allowed)).toThrow(DisallowedLicenseError)
    }
  })

  it('fails on a package with no license field unless overridden', () => {
    expect(() => groupNpm([npm('x', null)])).toThrow(/no license field/)
    const groups = groupNpm([npm('x', null)], { 'x@1.0.0': { license: 'MIT' } })
    expect(groups[0].id).toBe('MIT')
  })

  it('fails on a package with no license file unless its text is supplied', () => {
    const dep = npm('x', 'MIT', { licenseText: null })
    expect(() => groupNpm([dep])).toThrow(/no license file/)
    const groups = groupNpm([dep], { 'x@1.0.0': { licenseText: 'MIT text' } })
    expect(groups[0].text).toBe('MIT text')
  })

  it('groups by chosen license and text', () => {
    const groups = groupNpm([npm('a', 'MIT', { licenseText: 't' }), npm('b', 'MIT', { licenseText: 't' })])
    expect(groups).toHaveLength(1)
    expect(groups[0].packages.map((p) => p.name)).toEqual(['a', 'b'])
  })

  it('keeps every version of a package', () => {
    const groups = groupNpm([
      npm('d3-path', 'ISC', { version: '1.0.9', licenseText: 't' }),
      npm('d3-path', 'ISC', { version: '3.1.0', licenseText: 't' }),
    ])
    expect(groups[0].packages.map((p) => p.version)).toEqual(['1.0.9', '3.1.0'])
  })

  it('carries the NOTICE file into the page after the license text', () => {
    const groups = groupNpm([npm('es-toolkit', 'MIT', { noticeText: 'Lodash notice <b>' })])
    expect(groups[0].packages[0].notice).toBe('Lodash notice <b>')
    const html = renderLicensesHtml({ groups, rustIncluded: false })
    expect(html).toContain('Lodash notice &lt;b&gt;')
    expect(html.indexOf('es-toolkit license')).toBeLessThan(html.indexOf('Lodash notice'))
  })
})

describe('inlinedAsNpm', () => {
  const entry: InlinedPackage = {
    name: 'langium',
    version: '4.2.1',
    license: 'MIT',
    repository: 'https://github.com/eclipse-langium/langium',
    licenseText: 'MIT text',
    inlinedBy: '@mermaid-js/parser@2.0.0',
  }

  it('lists the inlined packages of a bundled parent', () => {
    const out = inlinedAsNpm([entry], [npm('@mermaid-js/parser', 'MIT', { version: '2.0.0' })])
    expect(out.map((d) => `${d.name}@${d.version}`)).toEqual(['langium@4.2.1'])
    const [g] = groupNpm(out)
    expect(g.packages[0].note).toBe('bundled inside @mermaid-js/parser@2.0.0')
  })

  it('leaves them out when the parent is not in the bundle', () => {
    expect(inlinedAsNpm([entry], [npm('react', 'MIT')])).toEqual([])
  })

  it('fails when the parent is another version than the list was made for', () => {
    expect(() => inlinedAsNpm([entry], [npm('@mermaid-js/parser', 'MIT', { version: '2.1.0' })])).toThrow(
      /inlined-packages\.json/,
    )
  })
})

describe('groupRust / mergeGroups', () => {
  const crate = (name: string) => ({ crate: { name, version: '1.0.0', repository: `https://github.com/x/${name}` } })
  const out = (names: string[]): CargoAboutOutput => ({
    licenses: [{ id: 'MPL-2.0', name: 'Mozilla Public License 2.0', text: 'mpl', used_by: names.map(crate) }],
  })

  it('merges several cargo-about outputs and de-duplicates a shared crate', () => {
    const groups = groupRust([out(['a', 'b']), out(['b', 'c'])])
    expect(groups).toHaveLength(1)
    expect(groups[0].packages.map((p) => p.name)).toEqual(['a', 'b', 'c'])
  })

  it('uses one display name per license id across sources', () => {
    const merged = mergeGroups(groupRust([out(['a'])]), groupNpm([npm('m', 'MPL-2.0', { licenseText: 'other' })], {}, ALLOWED))
    expect(merged.map((g) => g.name)).toEqual(['Mozilla Public License 2.0', 'Mozilla Public License 2.0'])
  })

  it('rejects a GPL group', () => {
    const g: LicenseGroup = { id: 'LGPL-2.1-or-later', name: 'x', text: '', packages: [] }
    expect(() => assertNoStrongCopyleft([g])).toThrow(DisallowedLicenseError)
  })
})

describe('normalizeRepositoryUrl', () => {
  it('turns the usual package.json forms into https URLs', () => {
    expect(normalizeRepositoryUrl('git+https://github.com/kieler/elkjs.git')).toBe('https://github.com/kieler/elkjs')
    expect(normalizeRepositoryUrl('github:fabiospampinato/khroma')).toBe('https://github.com/fabiospampinato/khroma')
    expect(normalizeRepositoryUrl({ url: 'git://github.com/a/b.git' })).toBe('https://github.com/a/b')
    expect(normalizeRepositoryUrl('git@github.com:a/b.git')).toBe('https://github.com/a/b')
  })

  it('refuses anything that is not http(s)', () => {
    expect(normalizeRepositoryUrl('javascript:alert(1)')).toBeNull()
    expect(normalizeRepositoryUrl(null)).toBeNull()
  })
})

describe('renderLicensesHtml', () => {
  const group = (id: string, name: string, text: string, repository: string | null): LicenseGroup => ({
    id,
    name,
    text,
    packages: [{ name: 'pkg<1>', version: '1.0.0', kind: 'rust', repository }],
  })

  it('escapes license texts and package names', () => {
    const html = renderLicensesHtml({
      groups: [group('MIT', 'MIT License', '<script>alert("x")</script> & co', null)],
      rustIncluded: true,
    })
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; co')
    expect(html).toContain('pkg&lt;1&gt;')
  })

  it('adds the upstream source for MPL-2.0 and EPL-2.0 only', () => {
    const html = renderLicensesHtml({
      groups: [
        group('MPL-2.0', 'Mozilla Public License 2.0', 'a', 'https://github.com/servo/cssparser'),
        group('EPL-2.0', 'EPL-2.0', 'b', null),
        group('MIT', 'MIT', 'c', 'https://github.com/x/y'),
      ],
      rustIncluded: true,
    })
    expect(html.match(/Source:/g)).toHaveLength(2)
    expect(html).toContain('https://github.com/servo/cssparser')
    // No repository: falls back to the registry page of that version.
    expect(html).toContain('https://crates.io/crates/pkg%3C1%3E/1.0.0')
  })

  it('says where the Rust crates come from when they are missing', () => {
    const html = renderLicensesHtml({ groups: [], rustIncluded: false })
    expect(html).toContain('make app-build')
  })

  it('escapeHtml covers the attribute-breaking characters', () => {
    expect(escapeHtml(`"'<>&`)).toBe('&quot;&#39;&lt;&gt;&amp;')
  })

  describe('languages', () => {
    const pkg = (name: string, kind: 'rust' | 'npm' | 'font'): LicensedPackage => ({
      name,
      version: '1.0.0',
      kind,
      repository: null,
      notice: 'n',
    })
    const groups: LicenseGroup[] = [
      {
        id: 'MPL-2.0',
        name: 'Mozilla Public License 2.0',
        text: 'text',
        packages: [pkg('a', 'rust'), pkg('b', 'npm')],
      },
      { id: 'OFL-1.1', name: 'OFL-1.1', text: 'ofl', packages: [pkg('f', 'font')] },
    ]

    it('renders English by default, the same as lang: en', () => {
      const html = renderLicensesHtml({ groups, rustIncluded: true })
      expect(renderLicensesHtml({ groups, rustIncluded: true, lang: 'en' })).toBe(html)
      expect(html).toContain('<html lang="en">')
      expect(html).toContain('<title>Third-Party Licenses</title>')
      expect(html).toContain(
        'serpiff includes the following third-party software. 1 Rust crates · 1 npm packages · 1 fonts.</p>',
      )
      expect(html).toContain(
        '<h2>Mozilla Public License 2.0 (MPL-2.0) <span class="muted">· 2 packages</span></h2>',
      )
      expect(html).toMatch(/<strong>Source:<\/strong> <a href="https:\/\/crates\.io\//)
      expect(html).toContain('<summary>License text</summary>')
      expect(html).toContain('<summary>Notices</summary>')
    })

    it('renders Japanese texts and keeps names, kinds and license texts as they are', () => {
      const html = renderLicensesHtml({ groups, rustIncluded: true, lang: 'ja' })
      expect(html).toContain('<html lang="ja">')
      expect(html).toContain('<title>サードパーティのライセンス</title>')
      expect(html).toContain('<h1>サードパーティのライセンス</h1>')
      expect(html).toContain(
        'serpiffには次のサードパーティのソフトウェアが含まれています。Rustのクレート1件・npmのパッケージ1件・フォント1件</p>',
      )
      expect(html).toContain(
        '<h2>Mozilla Public License 2.0 (MPL-2.0)<span class="muted">・パッケージ2件</span></h2>',
      )
      expect(html).toContain('<h2>OFL-1.1<span class="muted">・パッケージ1件</span></h2>')
      expect(html).toMatch(/<strong>ソース：<\/strong><a href="https:\/\/crates\.io\//)
      expect(html).toContain('<summary>ライセンスの本文</summary>')
      expect(html).toContain('<summary>告知</summary>')
      expect(html).toContain('<span class="pkg">a</span> <span class="ver">1.0.0</span> <span class="kind">rust</span>')
      expect(html).toContain('<pre>text</pre>')
      expect(html).not.toContain('Third-Party')
      expect(html).not.toContain('License text')
    })

    it('leaves the developer note about missing Rust crates in English', () => {
      const html = renderLicensesHtml({ groups: [], rustIncluded: false, lang: 'ja' })
      expect(html).toContain('make app-build')
      expect(html).not.toContain('Rustのクレート')
    })
  })
})
