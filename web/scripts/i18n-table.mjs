// 表示の言語の辞書を 1 つの Markdown の表にして標準出力に出す（design.md §44 「並べて確かめる表」）。
//
//   node scripts/i18n-table.mjs [PREFIX]        （`make i18n-table [PREFIX=<キーの前方>]`）
//
// web の辞書（src/i18n/en.ts, ja.ts）は Node の型の除去でそのまま読み、Rust の辞書は
// `cargo run -q -p serpiff-i18n --bin i18n-dump` の JSON（{ key, name, en, ja } の配列）で読む。
// 列は キー | English | 日本語 | 使う場所。使う場所は、そのキーを参照しているファイル（web は web/src、
// Rust は crates。Rust は識別子 `name` で探す）。辞書自身とテストのファイルは含めない。
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const HEADER = ['キー', 'English', '日本語', '使う場所']

/** 表のセルに入れる文字列にする（`|` はエスケープ、改行は空白）。 */
export function escapeCell(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

/** テストのファイルか（使う場所から除く）。 */
export function isTestFile(path) {
  const p = path.split(sep).join('/')
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(p) || /(^|\/)tests?\//.test(p) || /(^|\/)tests?\.rs$/.test(p) || /_tests?\.rs$/.test(p)
}

/** web のキーを文字列として参照しているか（引用符で囲んだキーそのもの）。 */
export function referencesWebKey(text, key) {
  return ["'", '"', '`'].some((q) => text.includes(q + key + q))
}

/** Rust の識別子を参照しているか（語として）。 */
export function referencesRustName(text, name) {
  return new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(text)
}

/** `files`（{ path, text }）のうち `matches(text)` のものの path を、重複なく並べて返す。 */
export function usesIn(files, matches) {
  return [...new Set(files.filter((f) => matches(f.text)).map((f) => f.path))].sort()
}

/**
 * 行を作る。`web` は { key: [en, ja] } でなく { key, en, ja }[]、`rust` は i18n-dump の配列。
 * `webFiles` / `rustFiles` は { path, text }[]（辞書自身とテストは呼ぶ側が除く）。キーで並べる。
 */
export function buildRows({ web, rust, webFiles, rustFiles }) {
  const webKeys = new Set(web.map((e) => e.key))
  const dup = rust.map((e) => e.key).filter((k) => webKeys.has(k))
  if (dup.length > 0) throw new Error(`the same key is in the web and the Rust dictionary: ${dup.join(', ')}`)
  const rows = [
    ...web.map((e) => ({ key: e.key, en: e.en, ja: e.ja, uses: usesIn(webFiles, (t) => referencesWebKey(t, e.key)) })),
    ...rust.map((e) => ({ key: e.key, en: e.en, ja: e.ja, uses: usesIn(rustFiles, (t) => referencesRustName(t, e.name)) })),
  ]
  return rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

/** キーが `prefix` で始まる行だけ。空や未指定なら全部。 */
export function filterByPrefix(rows, prefix) {
  return prefix ? rows.filter((r) => r.key.startsWith(prefix)) : rows
}

/** Markdown の表にする。 */
export function renderTable(rows) {
  const line = (cells) => `| ${cells.join(' | ')} |`
  return [
    line(HEADER),
    line(HEADER.map(() => '---')),
    ...rows.map((r) => line([`\`${escapeCell(r.key)}\``, escapeCell(r.en), escapeCell(r.ja), r.uses.map((u) => `\`${escapeCell(u)}\``).join('<br>')])),
  ].join('\n')
}

function walk(dir) {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'target' || e.name.startsWith('.')) continue
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out
}

function readFiles(root, dir, exts, skip) {
  return walk(join(root, dir))
    .filter((p) => exts.some((x) => p.endsWith(x)))
    .map((p) => ({ path: relative(root, p).split(sep).join('/'), text: readFileSync(p, 'utf8') }))
    .filter((f) => !isTestFile(f.path) && !skip(f.path))
}

async function loadWebDictionary(webDir) {
  const en = (await import(pathToFileURL(join(webDir, 'src/i18n/en.ts')).href)).en
  const ja = (await import(pathToFileURL(join(webDir, 'src/i18n/ja.ts')).href)).ja
  return Object.keys(en).map((key) => ({ key, en: en[key], ja: ja[key] }))
}

async function main() {
  const webDir = join(fileURLToPath(import.meta.url), '..', '..')
  const root = join(webDir, '..')
  const prefix = process.argv[2] ?? ''
  const web = await loadWebDictionary(webDir)
  const rust = JSON.parse(
    execFileSync('cargo', ['run', '-q', '-p', 'serpiff-i18n', '--bin', 'i18n-dump'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 24 }),
  )
  const webFiles = readFiles(root, 'web/src', ['.ts', '.tsx'], (p) => p.startsWith('web/src/i18n/') || p.includes('.stories.'))
  const rustFiles = readFiles(root, 'crates', ['.rs'], (p) => p.startsWith('crates/i18n/'))
  console.log(renderTable(filterByPrefix(buildRows({ web, rust, webFiles, rustFiles }), prefix)))
}

// 直接実行されたときだけ動かす（シンボリックリンク経由でも一致するよう realpath で比べる）
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main()
