// `npm run app:build` (make app-build). Builds the release app and its installer on the OS it runs on:
// macOS -> .app and .dmg, Windows -> the NSIS setup.exe (bundle.targets in crates/app/tauri.{macos,windows}.conf.json).
// This is a Node script, not an `&&` chain with `PATH=... cross-env`, because cmd.exe runs neither the
// `VAR=value cmd` form nor `$PWD`.
//   1. prepare-rust-licenses.mjs: the Rust dependencies' licenses (design.md §22)
//   2. prepare-serp-sidecar.mjs: build serp and put it where Tauri's externalBin looks (design.md §30)
//   3. tauri build, with crates/app/tauri.bundle.conf.json on top (externalBin)
// The actool shim (web/scripts/actool-shim) is for macOS only: it works around actool failing under the npm Tauri CLI.
import { spawnSync } from 'node:child_process'
import { dirname, delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const web = join(here, '..')

function run(args, env = process.env) {
  const r = spawnSync(process.execPath, args, { cwd: web, stdio: 'inherit', env })
  if (r.error) {
    console.error(`app-build: ${r.error.message}`)
    process.exit(1)
  }
  if (r.status !== 0) process.exit(r.status ?? 1)
}

run([join(here, 'prepare-rust-licenses.mjs')])
run([join(here, 'prepare-serp-sidecar.mjs')])

const env = {
  ...process.env,
  TAURI_APP_PATH: '../crates/app',
  SERPIFF_RUST_LICENSES: '../target/third-party/rust-licenses.json',
}
if (process.platform === 'darwin') {
  env.PATH = `${join(here, 'actool-shim')}${delimiter}${process.env.PATH ?? ''}`
}

// Run the CLI's own entry with node: `node_modules/.bin/tauri` is a .cmd shim on Windows, which spawn cannot start without a shell.
const tauri = join(web, 'node_modules', '@tauri-apps', 'cli', 'tauri.js')
run([tauri, 'build', '--config', '../crates/app/tauri.bundle.conf.json', ...process.argv.slice(2)], env)
