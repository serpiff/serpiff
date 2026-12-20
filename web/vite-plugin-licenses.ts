// Emits `third-party-licenses.html` and `third-party-licenses.ja.html` into the build output
// (docs/design.md §22 「依存のライセンス」, §44): the npm packages that ended up in the bundle (collected
// by `rollup-plugin-license`, the main build and the highlight worker build
// alike), the Rust crates from `cargo about` (`scripts/prepare-rust-licenses.mjs`,
// run by `npm run app:build`), and the bundled font's license.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import licenseModule from 'rollup-plugin-license'
import type { Plugin } from 'vite'
import type { Lang } from './src/i18n/translate.ts'
import {
  type CargoAboutOutput,
  type LicenseGroup,
  type InlinedPackage,
  type NpmDependency,
  type NpmOverride,
  type InlineMarker,
  assertNoStrongCopyleft,
  DisallowedLicenseError,
  findInlineMarkers,
  groupNpm,
  groupRust,
  inlinedAsNpm,
  mergeGroups,
  renderLicensesHtml,
  unlistedMarkers,
} from './src/licenses/model.ts'

// The package is CommonJS (`module.exports = fn`) but its typings say `export default`,
// which `nodenext` reads as the namespace; at run time Node's interop gives the function.
const license = licenseModule as unknown as typeof licenseModule.default

/** Set by `npm run app:build` to the merged `cargo about` JSON (relative to `web/`). */
export const RUST_LICENSES_ENV = 'SERPIFF_RUST_LICENSES'

/** Bundled packages whose `package.json` has no `license` field (the value is what their license file says) or that ship no license file. */
const NPM_OVERRIDES: Record<string, NpmOverride> = {
  'khroma@2.1.0': { license: 'MIT' },
  // The npm package ships no LICENSE; the text is the repository's LICENSE
  // (github.com/kazuhikoarase/qrcode-generator), MIT as its package.json says.
  'qrcode-generator@2.0.4': {
    licenseText: `MIT License

Copyright (c) 2009 Kazuhiko Arase

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`,
  },
}

/** Packages inlined into another package's dist, listed by hand (docs/design.md §22). */
const INLINED_PACKAGES = 'licenses/inlined-packages.json'

const FONT_LICENSE = 'public/fonts/OFL-Fredoka.txt'

export interface LicensesPlugins {
  /** For the top-level `plugins`. */
  main: Plugin[]
  /** For `worker.plugins`: the worker bundle has its own dependency set. */
  worker: Plugin[]
}

export function licensesPlugins(root: string): LicensesPlugins {
  const npm = new Map<string, NpmDependency>()
  const collect = (deps: readonly NpmDependency[]) => {
    for (const d of deps) npm.set(`${d.name}@${d.version}`, d)
  }
  const collector = () =>
    license({
      thirdParty: { multipleVersions: true, output: (deps) => collect(deps as readonly NpmDependency[]) },
    }) as Plugin
  const buildOnly = (plugin: Plugin): Plugin => ({ ...plugin, apply: 'build' })

  // esbuild markers (`// ../node_modules/<name>`) found in the source of the modules that
  // ended up in a bundle (main and worker alike), keyed by `name@version`, with where they are from.
  const markers = new Map<string, { marker: InlineMarker; from: Set<string> }>()
  const markerScanner = (): Plugin => {
    const perModule = new Map<string, InlineMarker[]>()
    return {
      name: 'serpiff-inline-marker-scan',
      apply: 'build',
      transform: {
        // Run the JS handler only for modules that have an esbuild marker line.
        filter: { id: /node_modules/, code: /^\s*\/\/ (\.\.\/)*node_modules\//m },
        order: 'pre',
        handler(code, id) {
          const found = findInlineMarkers(code)
          if (found.length > 0) perModule.set(id, found)
          return null
        },
      },
      generateBundle(_options, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== 'chunk') continue
          for (const [id, mod] of Object.entries(chunk.modules)) {
            if (mod.renderedLength <= 0) continue
            for (const marker of perModule.get(id) ?? []) {
              const key = `${marker.name}@${marker.version ?? ''}`
              const entry = markers.get(key) ?? { marker, from: new Set<string>() }
              entry.from.add(path.relative(root, id).replace(/^(\.\.\/)+/, ''))
              markers.set(key, entry)
            }
          }
        }
      },
    }
  }

  const emit: Plugin = {
    name: 'serpiff-third-party-licenses',
    apply: 'build',
    // After `rollup-plugin-license`'s own `generateBundle`, which fills `npm`.
    generateBundle: {
      order: 'post',
      handler() {
        const rustPath = process.env[RUST_LICENSES_ENV]
        const rust: CargoAboutOutput[] | null = rustPath
          ? (JSON.parse(readFileSync(path.resolve(root, rustPath), 'utf8')) as CargoAboutOutput[])
          : null

        const font: LicenseGroup = {
          id: 'OFL-1.1',
          name: 'SIL Open Font License 1.1',
          text: readFileSync(path.resolve(root, FONT_LICENSE), 'utf8'),
          packages: [
            {
              name: 'Fredoka',
              version: '',
              kind: 'font',
              repository: 'https://github.com/hafontia/Fredoka-One',
            },
          ],
        }
        const inlined = JSON.parse(
          readFileSync(path.resolve(root, INLINED_PACKAGES), 'utf8'),
        ) as InlinedPackage[]
        const bundled = [...npm.values()]
        const inlinedDeps = inlinedAsNpm(inlined, bundled)
        // A package that a bundled dist inlined (esbuild left a marker) must be in the bundle or
        // in `inlined-packages.json`; otherwise its license would be missing from the notices.
        const unlisted = unlistedMarkers(
          [...markers.values()].map((m) => m.marker),
          [...bundled, ...inlined],
        )
        if (unlisted.length > 0) {
          const lines = unlisted.map((m) => {
            const from = [...(markers.get(`${m.name}@${m.version ?? ''}`)?.from ?? [])].slice(0, 3)
            return `  ${m.name}${m.version ? `@${m.version}` : ''} (inlined in ${from.join(', ')})`
          })
          throw new DisallowedLicenseError(
            `packages inlined into a bundled dist are missing from ${INLINED_PACKAGES}:\n${lines.join('\n')}\nadd them with the license text of that version`,
          )
        }
        const groups = mergeGroups(
          groupNpm([...bundled, ...inlinedDeps], NPM_OVERRIDES),
          rust ? groupRust(rust) : [],
          [font],
        )
        // Also fails the build if a GPL / LGPL / AGPL package slipped in
        // (`groupNpm` already rejects any npm license that is not on its allow list).
        assertNoStrongCopyleft(groups)
        const pages: [Lang, string][] = [
          ['en', 'third-party-licenses.html'],
          ['ja', 'third-party-licenses.ja.html'],
        ]
        for (const [lang, fileName] of pages) {
          this.emitFile({
            type: 'asset',
            fileName,
            source: renderLicensesHtml({ groups, rustIncluded: rust !== null, lang }),
          })
        }
      },
    },
  }

  return { main: [buildOnly(collector()), markerScanner(), emit], worker: [buildOnly(collector()), markerScanner()] }
}
