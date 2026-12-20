// Emits `offline.html` and `sw.js` into the root of the build output (docs/design.md §90), not into `assets/`: the server
// serves everything but `assets/*` with `no-cache`, which a service worker's script needs. `sw.js` is `pwa/sw.template.js`
// with `pwa/offlineDecision.ts` (transpiled) put in, and a hash of the offline page and of that script in its cache name: it is
// byte-for-byte the same until the offline page or the decision changes, and then the worker is replaced.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import type { Plugin } from 'vite'

const DECISION_MARKER = '// __DECISION__'
const HASH_MARKER = '__OFFLINE_HASH__'

/** Builds `sw.js` from the files in `<root>/pwa`. Throws when it cannot be assembled: a worker that silently lacks its
 * decision, or that still has an `import` / `export`, would not run (a classic worker is a script, not a module). */
export function buildServiceWorker(root: string): { sw: string; offline: string; hash: string } {
  const read = (name: string) => readFileSync(path.join(root, 'pwa', name), 'utf8')
  const offline = read('offline.html')
  const template = read('sw.template.js')
  if (!template.includes(DECISION_MARKER)) throw new Error(`pwa/sw.template.js has no ${DECISION_MARKER}`)
  if (!template.includes(HASH_MARKER)) throw new Error(`pwa/sw.template.js has no ${HASH_MARKER}`)
  const decision = ts
    .transpileModule(read('offlineDecision.ts'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } })
    .outputText.replace(/^export /gm, '')
  if (/^\s*(import|export)\b/m.test(decision)) {
    throw new Error('pwa/offlineDecision.ts still has an import or export after it was put into sw.js')
  }
  const body = template.replace(DECISION_MARKER, () => decision)
  const hash = createHash('sha256').update(offline).update(body).digest('hex').slice(0, 16)
  return { sw: body.replaceAll(HASH_MARKER, hash), offline, hash }
}

export function pwaPlugin(root: string): Plugin {
  return {
    name: 'serpiff-pwa',
    apply: 'build',
    generateBundle() {
      const { sw, offline } = buildServiceWorker(root)
      this.emitFile({ type: 'asset', fileName: 'offline.html', source: offline })
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: sw })
    },
  }
}
