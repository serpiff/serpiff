// `npm run app:build` の最初の段（design.md §22 「依存のライセンス」）。
// 同梱する 2 つのバイナリ（serpiff-app と serpiff-cli の `serp`）の Rust の依存の
// ライセンスを `cargo about` で集め、target/third-party/rust-licenses.json に置く。
// これを vite build に SERPIFF_RUST_LICENSES で渡して third-party-licenses.html と
// third-party-licenses.ja.html に入れる（vite-plugin-licenses.ts）。生成物は target/ の下なので git に入らない。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const outDir = join(root, 'target', 'third-party')
const merged = join(outDir, 'rust-licenses.json')

const INSTALL = 'cargo install cargo-about --locked --features cli'

try {
  execFileSync('cargo', ['about', '--version'], { stdio: 'ignore' })
} catch {
  console.error(
    `cargo-about is not installed. It lists the Rust dependencies' licenses for the app\n` +
      `(docs/design.md §22). Install it with:\n\n  ${INSTALL}\n`,
  )
  process.exit(1)
}

// cargo-about only looks for license files. A crate's NOTICE file (Apache-2.0 §4(d))
// is picked up here from the crate's own directory and shown after the license text.
// (No crate in the graph ships one as of 2026-10-07; this keeps it that way when one does.)
// Crates that build other projects' sources into the binary (cargo-about reads only the crate's own license,
// so a notice the bundled project's license asks for would be missing). crate name -> a list of either
//   { name, file }:                 a license file of the bundled project, relative to the crate's directory;
//   { name, source, files, marker }: a copyright line written inside source files (there is no LICENSE file for it): each of
//                                   `files` must contain `marker`, and the notice shows the line with the MIT permission text
//                                   (`MIT_TEXT`) under the holder the line names. `source` is where the code comes from.
// A listed file that is gone, or a marker that is no longer in a file, stops the build (a new version moved or dropped it:
// look again, and grep the build's sources for other such lines). Today: whisper-rs-sys (Unlicense) compiles whisper.cpp and ggml
// (MIT, "Copyright (c) 2023-2024 The ggml authors"; ggml has no LICENSE of its own in this tree, whisper.cpp/LICENSE covers it)
// and the YaRN rope code that two of its files carry with its own MIT line (docs/design.md §22, §82). Checked on 0.15.0 with
// the build's own CMake cache: GGML_LLAMAFILE (Mozilla's sgemm) and GGML_CPU_KLEIDIAI (Arm) are OFF, so those files are not compiled.
const MIT_TEXT = (holder) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`

const BUNDLED_SOURCES = {
  'whisper-rs-sys': [
    { name: 'whisper.cpp / ggml', file: 'whisper.cpp/LICENSE' },
    {
      name: 'YaRN (rope_yarn)',
      source: 'https://github.com/jquesnelle/yarn',
      files: ['whisper.cpp/ggml/src/ggml-cpu/ops.cpp', 'whisper.cpp/ggml/src/ggml-metal/ggml-metal.metal'],
      marker: 'MIT licensed. Copyright (c) 2023 Jeffrey Quesnelle and Bowen Peng.',
      holder: '2023 Jeffrey Quesnelle and Bowen Peng',
    },
  ],
}

function bundledNotice(crate, dir) {
  const parts = []
  for (const entry of BUNDLED_SOURCES[crate.name] ?? []) {
    const where = `${crate.name} ${crate.version}: the bundled ${entry.name}`
    if (entry.file) {
      const path = join(dir, entry.file)
      if (!existsSync(path)) {
        throw new Error(`${where} has no license at ${entry.file} (BUNDLED_SOURCES in prepare-rust-licenses.mjs)`)
      }
      parts.push(`Bundled source: ${entry.name}\n\n${readFileSync(path, 'utf8').trim()}`)
      continue
    }
    for (const file of entry.files) {
      const path = join(dir, file)
      if (!existsSync(path) || !readFileSync(path, 'utf8').includes(entry.marker)) {
        throw new Error(`${where}: "${entry.marker}" is not in ${file} (BUNDLED_SOURCES in prepare-rust-licenses.mjs)`)
      }
    }
    parts.push(
      `Bundled source: ${entry.name} (${entry.source}), in ${entry.files.map((f) => f.replace(/^whisper\.cpp\//, '')).join(' and ')}\n\n` +
        `${entry.marker}\n\n${MIT_TEXT(entry.holder)}`,
    )
  }
  return parts
}

function withNotices(output) {
  for (const lic of output.licenses) {
    for (const { crate } of lic.used_by) {
      const dir = dirname(crate.manifest_path)
      const notice = readdirSync(dir).find((f) => /^NOTICE(\.[a-z]+)?$/i.test(f))
      const parts = [...(notice ? [readFileSync(join(dir, notice), 'utf8')] : []), ...bundledNotice(crate, dir)]
      if (parts.length > 0) crate.notice = parts.join('\n\n')
    }
  }
  return output
}

try {
  mkdirSync(outDir, { recursive: true })
  rmSync(merged, { force: true }) // never leave a stale file for the vite build to pick up
  const outputs = ['app', 'cli'].map((name) => {
    const file = join(outDir, `${name}.json`)
    execFileSync(
      'cargo',
      [
        'about', 'generate',
        '--config', join(root, 'about.toml'),
        '--manifest-path', join(root, 'crates', name, 'Cargo.toml'),
        '--locked', '--fail', '--format', 'json',
        '--output-file', file,
      ],
      { cwd: root, stdio: 'inherit' },
    )
    return withNotices(JSON.parse(readFileSync(file, 'utf8')))
  })
  writeFileSync(merged, JSON.stringify(outputs))
  console.log(`rust licenses -> ${merged}`)
} catch (e) {
  console.error(`prepare-rust-licenses failed: ${e.message}`)
  process.exit(e.status ?? 1)
}
