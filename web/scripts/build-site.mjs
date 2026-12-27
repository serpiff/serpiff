// 公開のサイト（serpiff.com）を作る（design.md §17 「公開のサイト」）。
//
//   node scripts/build-site.mjs        （`make site`）
//
// 出力は、リポジトリ直下の target/ の下。
//   site/       GitHub Pages に出すもの（HTML のほか、og.png、sitemap.xml、robots.txt など。design.md §17「検索と共有」）
//   site-repo/  serpiff/serpiff の main に置く README.md・CHANGELOG.md と ISSUE_TEMPLATE/（Pages には出さない）
//
// 出力に空欄の印 `〔` が残っていても、ビルドは成功し、どのファイルの何行目かを警告として出す。
// 空欄のある文書を公開しないための停止は、ワークフローの deploy ジョブが成果物に grep をかけて行う。
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, join, posix, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { marked } from 'marked'

// dmg への直リンク。`latest/download/<名前>` は名前に版を含められないので、リリースのワークフローが
// 同じ dmg を固定の名前 `serpiff_aarch64.dmg` でも付ける（design.md §17「リリース」。public のワークフロー `public/.github/workflows/release.yml`（書き出し後は `.github/workflows/release.yml`）と揃える）。
export const DMG_FILE_NAME = 'serpiff_aarch64.dmg'
export const DOWNLOAD_URL = `https://github.com/serpiff/serpiff/releases/latest/download/${DMG_FILE_NAME}`
// Releases の最新のページ。Windows の手動のインストール（setup.exe は版を含む名前なので直リンクにせず、一覧から選んでもらう）。
export const RELEASES_URL = 'https://github.com/serpiff/serpiff/releases/latest'

// legal/*.md から作るページ（出力のパスは GitHub Pages が `/legal/eula` で返す形）
export const LEGAL_PAGES = [
  { src: 'EULA.md', out: 'legal/eula.html', description: 'serpiff使用許諾契約書' },
  { src: 'PRIVACY.md', out: 'legal/privacy.html', description: 'serpiffプライバシーポリシー' },
  { src: 'TOKUSHOHO.md', out: 'legal/tokushoho.html', description: 'serpiffの特定商取引法に基づく表記' },
]

// 公開用の README（serpiff/serpiff の main）が絶対 URL で参照する画像。`img/readme/` に同じ名前で出す
// （design.md §17 「公開のサイト」）。.github/workflows/site.yml の paths も合わせる。ファイル名は site/README.md の `https://serpiff.com/img/readme/<名前>` と揃える。
export const README_IMAGES = [
  ...['viewed', 'peek', 'markdown', 'since-viewed'].flatMap((n) => ['light', 'dark'].map((s) => `docs/images/${n}-${s}.gif`)),
  ...['indent', 'storybook', 'questions', 'suggestions', 'develop'].flatMap((n) => ['light', 'dark'].map((s) => `docs/images/${n}-${s}.png`)),
  ...['light', 'dark'].map((s) => `docs/logo/serpiff-wordmark-${s}-glass.png`),
]
// serpiff/serpiff の main に置く README（英語が README.md、日本語が README-ja.md）。どちらも同じ画像を使う
export const README_FILES = ['README.md', 'README-ja.md']
// 同じく serpiff/serpiff の main に置く変更履歴（リポジトリ直下。英語が CHANGELOG.md、日本語が CHANGELOG-ja.md。design.md §17 「リリース」の Changelog）。
// README と違い、画像は参照せず、中身は版ごとの節なので README 向けの検査（画像の突き合わせ）は当てない
export const CHANGELOG_FILES = ['CHANGELOG.md', 'CHANGELOG-ja.md']
// アプリのフィードバックのボタンが開く Issue Form（design.md §13「レールと 1 区画ずつの表示」、Issue #1476）。元は `site/ISSUE_TEMPLATE/`。
// 成果物に `.git*` のパスがあると deploy が止まるので、`site-repo/ISSUE_TEMPLATE/` に置き、deploy が serpiff/serpiff の `.github/ISSUE_TEMPLATE/` へ揃える
export const ISSUE_TEMPLATE_FILES = ['bug_report.yml', 'feature_request.yml']
export const README_IMAGE_URL_PREFIX = 'https://serpiff.com/img/readme/'

const TEXT_EXTENSIONS = new Set(['.html', '.css', '.md', '.txt', ''])

export function repoRootFrom(scriptDir) {
  return join(scriptDir, '..', '..')
}

export function outputDirs(root) {
  return { siteDir: join(root, 'target', 'site'), repoDir: join(root, 'target', 'site-repo') }
}

// `/legal/eula` は `legal/eula.html`、`/` は `index.html`（GitHub Pages と同じ解決）
export function outputFileForUrl(url) {
  let p = new URL(url).pathname.replace(/^\/+/, '')
  if (p === '' || p.endsWith('/')) return `${p}index.html`
  if (posix.extname(p) === '') p += '.html'
  return p
}

// テキストの中の https://serpiff.com... の URL
export function siteUrlsIn(text) {
  const found = new Set()
  for (const m of text.matchAll(/https:\/\/serpiff\.com(?:\/[A-Za-z0-9._~\-/]*[A-Za-z0-9_~\-/])?/g)) found.add(m[0])
  return [...found]
}

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// Markdown を HTML にする。title は最初の `# ` 見出し
export function renderMarkdown(md) {
  const title = /^# (.+)$/m.exec(md)?.[1].trim() ?? ''
  return { title, html: marked.parse(md, { gfm: true, async: false }) }
}

// `{{name}}` を vars[name] で置き換える。知らない名前は例外（打ち間違いを出さないため）。
// 置き換えた結果は再び走査しない。
export function fillTemplate(template, vars) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, name) => {
    if (!(name in vars)) throw new Error(`unknown template variable: ${name}`)
    return vars[name]
  })
}

// layout.html の中の文（design.md §17 「言語」）。本文は言語ごとの site/*.body.html に書く。
// Star のボタンの文は、日本語のページも英語のままにしている（ユーザーが決めた文。辞書にあるのは、あとから変えられるようにするため）。
// 法務の文書は日本語だけなので、英語のページのフッターには「 (Japanese)」を付ける（web の画面と同じ）。
export const SITE_TEXTS = {
  ja: {
    lang: 'ja',
    langName: '日本語',
    home: '/',
    starLong: 'Give us a star!',
    starShort: 'Star',
    starsHidden: ' stars',
    eula: '使用許諾契約書',
    privacy: 'プライバシーポリシー',
    tokushoho: '特定商取引法に基づく表記',
  },
  en: {
    lang: 'en',
    langName: 'English',
    home: '/en/',
    starLong: 'Give us a star!',
    starShort: 'Star',
    starsHidden: ' stars',
    eula: 'License Agreement (Japanese)',
    privacy: 'Privacy Policy (Japanese)',
    tokushoho: 'Legal Notice (Japanese)',
  },
}

// トップの 2 つのページの <head> に置く、もう一方の言語への案内（Google は絶対 URL を求める）
export const SITE_ORIGIN = 'https://serpiff.com'
export const ALTERNATES = [
  { hreflang: 'ja', href: `${SITE_ORIGIN}/` },
  { hreflang: 'en', href: `${SITE_ORIGIN}/en/` },
  { hreflang: 'x-default', href: `${SITE_ORIGIN}/en/` },
]

// canonical の URL の一覧（design.md §17「検索と共有」）。404 以外のページの出力のパス → URL。
// canonical、og:url、sitemap.xml はすべてここから作る。URL は `outputFileForUrl` の逆（`index.html` は `/`、`.html` は付けない）
const canonicalUrlFor = (out) => `${SITE_ORIGIN}/${out.replace(/(^|\/)index\.html$/, '$1').replace(/\.html$/, '')}`
export const CANONICAL_URLS = Object.fromEntries(
  ['index.html', 'en/index.html', ...LEGAL_PAGES.map((p) => p.out)].map((out) => [out, canonicalUrlFor(out)]),
)

// 共有先のカードの画像（言語によらない 1 枚。元は docs/logo/serpiff-og.png）
export const OG_IMAGE = { url: `${SITE_ORIGIN}/og.png`, width: 1200, height: 630, alt: 'serpiff', src: 'docs/logo/serpiff-og.png', out: 'og.png' }
const OG_LOCALES = { ja: 'ja_JP', en: 'en_US' }

// sitemap.xml と robots.txt。lastmod は付けない（毎日ビルドし直すので、ビルドの日付は内容の更新を表さない）
export function sitemapXml() {
  const entries = Object.values(CANONICAL_URLS).map((u) => `  <url><loc>${escapeHtml(u)}</loc></url>\n`).join('')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}</urlset>\n`
}
export const ROBOTS_TXT = `User-agent: *\nAllow: /\n\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`

// 404 以外のページの canonical。一覧に無ければ例外（足し忘れたページが、メタタグなしで黙って出ないように）
function canonicalOf(out) {
  const url = CANONICAL_URLS[out]
  if (!url) throw new Error(`no canonical URL for page: ${out}`)
  return url
}

// canonical と OGP のタグ（404 以外のページ）。title と description はエスケープ済みのものを受け取る
function metaTags({ canonical, lang, alternates, title, description }) {
  const e = escapeHtml
  const tags = [
    `<link rel="canonical" href="${e(canonical)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="serpiff">`,
    `<meta property="og:title" content="${title}">`,
    `<meta property="og:description" content="${description}">`,
    `<meta property="og:url" content="${e(canonical)}">`,
    `<meta property="og:image" content="${e(OG_IMAGE.url)}">`,
    `<meta property="og:image:width" content="${OG_IMAGE.width}">`,
    `<meta property="og:image:height" content="${OG_IMAGE.height}">`,
    `<meta property="og:image:alt" content="${e(OG_IMAGE.alt)}">`,
    `<meta property="og:locale" content="${OG_LOCALES[lang]}">`,
    ...(alternates ? [`<meta property="og:locale:alternate" content="${OG_LOCALES[lang === 'ja' ? 'en' : 'ja']}">`] : []),
    `<meta name="twitter:card" content="summary_large_image">`,
  ]
  return tags.map((t) => `${t}\n`).join('')
}

// ボタンのアイコン。外部のファイルを読まないように、SVG を HTML の中に直接書く。
// 色は文字の色（currentColor）に合わせ、読み上げでは飛ばす（aria-hidden）。
const svgIcon = (body) =>
  `<svg class="icon" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`
export const ICONS = {
  // 下向きの矢印と受け皿
  download: svgIcon('<path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M4 17v3h16v-3"/>'),
}

// 背景のロゴ用のタイル。蛇のマーク（64×64）を 2 つ、384×384 の正方形の左上の隅と中央に置く。
// 縦横 384 ごと、斜めに 192 ずつずれて並ぶ（CSS の background-size は 132px × 132px で、ロゴは 22px）。
export function markTile(svg) {
  const m = /^([\s\S]*?<svg\b[^>]*>)([\s\S]*)<\/svg>\s*$/.exec(svg)
  if (!m || !m[1].includes('viewBox="0 0 64 64"')) throw new Error('unexpected icon svg: viewBox not found')
  const head = m[1].replace(/\s(?:width|height)="[^"]*"/g, '').replace('viewBox="0 0 64 64"', 'viewBox="0 0 384 384"')
  return `${head}<g>${m[2]}</g><g transform="translate(192 192)">${m[2]}</g></svg>\n`
}

// スター数として使える値（0 以上の安全な整数）
export const isStarCount = (n) => Number.isSafeInteger(n) && n >= 0

// 環境変数 SERPIFF_STAR_COUNT（Actions の前のステップが取った数）の読み取り。非負の整数の文字列だけ数にし、ほかは null。
export function parseStarCountEnv(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null
  const n = Number(value)
  return isStarCount(n) ? n : null
}

// 警告。Actions の上ではワークフローの警告の注釈にする。
function warn(message) {
  console.warn(process.env.GITHUB_ACTIONS === 'true' ? `::warning::${message}` : message)
}

// ヘッダーのリンクの、スター数の吹き出し。数が無い（取れなかった）ときは空。0 も出す。
export function starCountHtml(count, hidden = SITE_TEXTS.ja.starsHidden) {
  if (!isStarCount(count)) return ''
  // 見えない補足で、読み上げが「1,234 stars Give us a star!」と数と文字を分けて読めるようにする。星の絵文字は読ませない。
  return `<span class="star-count"><span class="star-emoji" aria-hidden="true">⭐️</span>${count.toLocaleString('en-US')}<span class="visually-hidden">${escapeHtml(hidden)}</span></span> `
}

// GitHub の API から serpiff/serpiff のスター数を取る。取れなければ理由を警告に出して null。
export async function fetchStarCount(fetchFn = fetch) {
  try {
    const res = await fetchFn('https://api.github.com/repos/serpiff/serpiff', {
      headers: { Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const n = (await res.json()).stargazers_count
    if (!isStarCount(n)) throw new Error('stargazers_count is not a non-negative integer')
    return n
  } catch (e) {
    warn(`could not get the star count, building the header without it: ${e instanceof Error ? e.message : e}`)
    return null
  }
}

// 共通の型に本文を入れる。body は出来上がった HTML（差し込みは済んでいる）。
// lang はページの言語（SITE_TEXTS のキー。既定は ja）。alternates が true なら hreflang の案内を <head> に置く（トップの 2 ページだけ）。
// canonical があれば、canonical と OGP のタグを置く（無ければ何も置かない。404）。
export function renderPage(layout, { title, description, body, lang = 'ja', alternates = false, canonical = null }, starCount = null) {
  const t = SITE_TEXTS[lang]
  const other = SITE_TEXTS[lang === 'ja' ? 'en' : 'ja']
  return fillTemplate(layout, {
    lang: t.lang,
    meta: canonical ? metaTags({ canonical, lang, alternates, title: escapeHtml(title), description: escapeHtml(description) }) : '',
    alternates: alternates ? ALTERNATES.map((a) => `<link rel="alternate" hreflang="${a.hreflang}" href="${a.href}">\n`).join('') : '',
    home_href: t.home,
    switch_href: other.home,
    switch_lang: other.lang,
    switch_label: other.langName,
    star_long: t.starLong,
    star_short: t.starShort,
    footer_eula: t.eula,
    footer_privacy: t.privacy,
    footer_tokushoho: t.tokushoho,
    star_count: starCountHtml(starCount, t.starsHidden),
    title: escapeHtml(title),
    description: escapeHtml(description),
    body,
  })
}

// 生成する HTML のページ: Map<サイトの中のパス, HTML>
export function buildPages({ siteSrc, legalDir, starCount = null }) {
  const read = (name) => readFileSync(join(siteSrc, name), 'utf8')
  const layout = read('layout.html')
  // 差し込みを通すのは site/*.body.html だけ。Markdown から作った HTML は通さない。
  const fillBody = (name) => fillTemplate(read(name), { download_url: DOWNLOAD_URL, releases_url: RELEASES_URL, icon_download: ICONS.download })
  const pages = new Map()

  pages.set(
    'index.html',
    renderPage(layout, {
      title: 'serpiff - Pull Requestを宣言ごとにレビューする',
      description: 'GitHubのPull Requestをローカルで効率的にレビューするためのツール。関数や型などの宣言ごとに読み進められます。',
      body: fillBody('index.body.html'),
      alternates: true,
      canonical: canonicalOf('index.html'),
    }, starCount),
  )
  pages.set(
    'en/index.html',
    renderPage(layout, {
      title: 'serpiff - Review pull requests declaration by declaration',
      description: 'A tool for efficiently reviewing GitHub pull requests locally. Read through them declaration by declaration, such as functions and types.',
      body: fillBody('index.en.body.html'),
      lang: 'en',
      alternates: true,
      canonical: canonicalOf('en/index.html'),
    }, starCount),
  )
  pages.set(
    '404.html',
    renderPage(layout, {
      title: 'ページが見つかりません / Page not found - serpiff',
      description: 'お探しのページは見つかりませんでした。 / The page you are looking for could not be found.',
      body: fillBody('404.body.html'),
    }, starCount),
  )
  for (const page of LEGAL_PAGES) {
    const { title, html } = renderMarkdown(readFileSync(join(legalDir, page.src), 'utf8'))
    pages.set(
      page.out,
      renderPage(layout, {
        title: `${title || page.description} - serpiff`,
        description: page.description,
        canonical: canonicalOf(page.out),
        body: `<article class="doc">\n${html}</article>`,
      }, starCount),
    )
  }
  return pages
}

function listFiles(dir, base = dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(full, base))
    else out.push(relative(base, full).split(sep).join('/'))
  }
  return out.sort()
}

// dir の下のテキストのファイルで、`〔` を含む行: [{ file, line, text }]
export function findBlanks(dir) {
  const hits = []
  for (const rel of listFiles(dir)) {
    if (!TEXT_EXTENSIONS.has(extname(rel))) continue
    readFileSync(join(dir, rel), 'utf8')
      .split('\n')
      .forEach((text, i) => {
        if (text.includes('〔')) hits.push({ file: rel, line: i + 1, text: text.trim() })
      })
  }
  return hits
}

export function formatBlanks(hits) {
  return hits.map((h) => `  ${h.file}:${h.line}  ${h.text.length > 100 ? `${h.text.slice(0, 100)}...` : h.text}`).join('\n')
}

// README が参照する画像の名前（`https://serpiff.com/img/readme/<名前>`）と README_IMAGES の名前が食い違えば例外
export function checkReadmeImages(readme, images = README_IMAGES, name = 'site/README.md') {
  const have = new Set(images.map((p) => posix.basename(p)))
  const used = new Set(siteUrlsIn(readme).filter((u) => u.startsWith(README_IMAGE_URL_PREFIX)).map((u) => u.slice(README_IMAGE_URL_PREFIX.length)))
  const missing = [...used].filter((n) => !have.has(n))
  const unused = [...have].filter((n) => !used.has(n))
  if (missing.length > 0) throw new Error(`${name} uses images that are not copied to img/readme: ${missing.join(', ')}`)
  if (unused.length > 0) throw new Error(`images copied to img/readme but not used by ${name}: ${unused.join(', ')}`)
}

// siteDir と repoDir を作り直して書き出す。blanks は両方のディレクトリの空欄（file は `site/...` `site-repo/...`）。
export function buildSite({ root, siteDir, repoDir, starCount = null }) {
  const siteSrc = join(root, 'site')
  const iconsDir = join(root, 'crates', 'app', 'icons')

  rmSync(siteDir, { recursive: true, force: true })
  rmSync(repoDir, { recursive: true, force: true })
  mkdirSync(siteDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })

  for (const [rel, html] of buildPages({ siteSrc, legalDir: join(root, 'legal'), starCount })) {
    const dest = join(siteDir, rel)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, html)
  }
  copyFileSync(join(siteSrc, 'style.css'), join(siteDir, 'style.css'))
  copyFileSync(join(siteSrc, 'carousel.js'), join(siteDir, 'carousel.js'))
  copyFileSync(join(iconsDir, '128x128@2x.png'), join(siteDir, 'icon.png'))
  copyFileSync(join(iconsDir, '32x32.png'), join(siteDir, 'favicon.png'))
  for (const scheme of ['light', 'dark']) {
    copyFileSync(join(root, 'docs', 'logo', `serpiff-wordmark-${scheme}-tight.svg`), join(siteDir, `wordmark-${scheme}.svg`))
    writeFileSync(join(siteDir, `mark-${scheme}.svg`), markTile(readFileSync(join(root, 'docs', 'logo', `serpiff-icon-${scheme}.svg`), 'utf8')))
  }
  copyFileSync(join(root, OG_IMAGE.src), join(siteDir, OG_IMAGE.out))
  writeFileSync(join(siteDir, 'sitemap.xml'), sitemapXml())
  writeFileSync(join(siteDir, 'robots.txt'), ROBOTS_TXT)
  writeFileSync(join(siteDir, 'CNAME'), 'serpiff.com\n')
  writeFileSync(join(siteDir, '.nojekyll'), '')
  const readmes = README_FILES.map((name) => ({ name, text: readFileSync(join(siteSrc, name), 'utf8') }))
  for (const { name, text } of readmes) checkReadmeImages(text, README_IMAGES, `site/${name}`)
  mkdirSync(join(siteDir, 'img', 'readme'), { recursive: true })
  for (const rel of README_IMAGES) copyFileSync(join(root, rel), join(siteDir, 'img', 'readme', posix.basename(rel)))
  for (const { name, text } of readmes) writeFileSync(join(repoDir, name), text)
  for (const name of CHANGELOG_FILES) copyFileSync(join(root, name), join(repoDir, name))
  mkdirSync(join(repoDir, 'ISSUE_TEMPLATE'), { recursive: true })
  for (const name of ISSUE_TEMPLATE_FILES) copyFileSync(join(siteSrc, 'ISSUE_TEMPLATE', name), join(repoDir, 'ISSUE_TEMPLATE', name))

  const blanks = [
    ...findBlanks(siteDir).map((h) => ({ ...h, file: `${basename(siteDir)}/${h.file}` })),
    ...findBlanks(repoDir).map((h) => ({ ...h, file: `${basename(repoDir)}/${h.file}` })),
  ]
  return { blanks }
}

async function main() {
  const root = repoRootFrom(dirname(fileURLToPath(import.meta.url)))
  const { siteDir, repoDir } = outputDirs(root)
  // Actions の build ジョブは、前のステップがトークン付きで取った数を環境変数で渡す（site.yml）。無ければここで取る。
  const starCount = parseStarCountEnv(process.env.SERPIFF_STAR_COUNT) ?? (await fetchStarCount())
  const { blanks } = buildSite({ root, siteDir, repoDir, starCount })
  console.log(`site: ${relative(root, siteDir)} (${listFiles(siteDir).length} files)`)
  if (blanks.length > 0) {
    console.warn(`\nwarning: 空欄の印 〔 が ${blanks.length} 行に残っています（公開の前に埋める）:`)
    console.warn(formatBlanks(blanks))
  }
}

// 直接実行されたときだけビルドする（シンボリックリンク経由でも一致するよう realpath で比べる）
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main()
