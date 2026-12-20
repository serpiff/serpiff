// `tauri build` で serp を externalBin として同梱するための準備（design.md §30）。
// serp をリリースビルドし、Tauri が要求するターゲットトリプル付きの名前で
// crates/app/binaries/ にコピーする。
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { cwd: root, encoding: 'utf8', ...opts })

try {
  const triple = run('rustc', ['--print', 'host-tuple']).trim()
  const exe = triple.includes('windows') ? '.exe' : ''

  run('cargo', ['build', '--release', '-p', 'serpiff-cli'], { stdio: 'inherit' })

  // CARGO_TARGET_DIR などで出力先が変わっていても、ビルドしたものを拾う
  const meta = JSON.parse(
    run('cargo', ['metadata', '--format-version', '1', '--no-deps'], {
      maxBuffer: 64 * 1024 * 1024,
    }),
  )

  const out = join(root, 'crates', 'app', 'binaries')
  mkdirSync(out, { recursive: true })
  const dest = join(out, `serp-${triple}${exe}`)
  copyFileSync(join(meta.target_directory, 'release', `serp${exe}`), dest)
  console.log(`serp -> ${dest}`)
} catch (e) {
  console.error(`prepare-serp-sidecar failed: ${e.message}`)
  process.exit(e.status ?? 1)
}
