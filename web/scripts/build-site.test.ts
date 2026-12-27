import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as site from './build-site.mjs';

const root = path.resolve(import.meta.dirname, '..', '..');
let tmp: string;
let siteDir: string;
let repoDir: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'serpiff-site-'));
  siteDir = path.join(tmp, 'site');
  repoDir = path.join(tmp, 'site-repo');
  site.buildSite({ root, siteDir, repoDir });
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function walk(dir: string, base = dir): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full, base) : [path.relative(base, full).split(path.sep).join('/')];
  });
}

describe('findBlanks', () => {
  it('reports file and 1-based line of each blank mark', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'blanks-'));
    fs.mkdirSync(path.join(dir, 'legal'));
    fs.writeFileSync(path.join(dir, 'legal', 'a.html'), 'ok\nmacOS 〔版〕以降\nok\n〔氏名〕');
    fs.writeFileSync(path.join(dir, 'b.png'), '〔');
    const hits = site.findBlanks(dir);
    expect(hits.map((h: { file: string; line: number }) => [h.file, h.line])).toEqual([
      ['legal/a.html', 2],
      ['legal/a.html', 4],
    ]);
  });

  it('returns nothing when there is no blank', () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'noblanks-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<p>ok</p>');
    expect(site.findBlanks(dir)).toEqual([]);
  });

  it('finds a blank mark in the site files and in the README for the repository', () => {
    const fakeRoot = fs.mkdtempSync(path.join(tmp, 'root-'));
    fs.cpSync(path.join(root, 'site'), path.join(fakeRoot, 'site'), { recursive: true });
    fs.cpSync(path.join(root, 'legal'), path.join(fakeRoot, 'legal'), { recursive: true });
    fs.cpSync(path.join(root, 'crates', 'app', 'icons'), path.join(fakeRoot, 'crates', 'app', 'icons'), { recursive: true });
    for (const scheme of ['light', 'dark']) {
      for (const name of [`serpiff-wordmark-${scheme}-tight.svg`, `serpiff-icon-${scheme}.svg`]) {
        const rel = path.join('docs', 'logo', name);
        fs.mkdirSync(path.dirname(path.join(fakeRoot, rel)), { recursive: true });
        fs.copyFileSync(path.join(root, rel), path.join(fakeRoot, rel));
      }
    }
    for (const rel of [...site.README_IMAGES, site.OG_IMAGE.src]) {
      fs.mkdirSync(path.dirname(path.join(fakeRoot, rel)), { recursive: true });
      fs.copyFileSync(path.join(root, rel), path.join(fakeRoot, rel));
    }
    for (const f of site.CHANGELOG_FILES) fs.copyFileSync(path.join(root, f), path.join(fakeRoot, f));
    fs.cpSync(path.join(root, 'site', 'ISSUE_TEMPLATE'), path.join(fakeRoot, 'site', 'ISSUE_TEMPLATE'), { recursive: true });
    for (const f of ['EULA.md', 'PRIVACY.md', 'TOKUSHOHO.md']) {
      const p = path.join(fakeRoot, 'legal', f);
      fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replaceAll('〔', '['));
    }
    // 本物の空欄に頼らない: コピーした site/ の空欄も外し、足した 3 か所だけにする
    for (const f of ['index.body.html', 'index.en.body.html', '404.body.html', 'README.md', 'README-ja.md', 'layout.html']) {
      const p = path.join(fakeRoot, 'site', f);
      fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replaceAll('〔', '['));
    }
    fs.appendFileSync(path.join(fakeRoot, 'legal', 'EULA.md'), '\n〔氏名〕\n');
    fs.appendFileSync(path.join(fakeRoot, 'site', 'README.md'), '\n〔address〕\n');
    fs.appendFileSync(path.join(fakeRoot, 'site', 'README-ja.md'), '\n〔住所〕\n');
    fs.appendFileSync(path.join(fakeRoot, 'site', 'index.body.html'), '\n<p>〔版〕</p>\n');
    fs.appendFileSync(path.join(fakeRoot, 'CHANGELOG-ja.md'), '\n〔変更〕\n');
    const out = path.join(fakeRoot, 'out');
    const { blanks } = site.buildSite({ root: fakeRoot, siteDir: path.join(out, 'site'), repoDir: path.join(out, 'site-repo') });
    expect(blanks.map((b) => b.file)).toEqual(['site/index.html', 'site/legal/eula.html', 'site-repo/CHANGELOG-ja.md', 'site-repo/README-ja.md', 'site-repo/README.md']);
  });
});

describe('page building', () => {
  it('turns a Markdown document into HTML with its title', () => {
    const { title, html } = site.renderMarkdown('# 題\n\n| a | b |\n|---|---|\n| 1 | 2 |\n');
    expect(title).toBe('題');
    expect(html).toContain('<table>');
  });

  it('rejects an unknown template variable', () => {
    expect(() => site.fillTemplate('{{nope}}', {})).toThrow();
  });
});

describe('star count in the header', () => {
  const layout = fs.readFileSync(path.join(root, 'site', 'layout.html'), 'utf8');
  const page = { title: 't', description: 'd', body: '<p>b</p>' };

  it('shows the count with thousands separators, and 0', () => {
    expect(site.renderPage(layout, page, 1234)).toContain('<span class="star-count"><span class="star-emoji" aria-hidden="true">⭐️</span>1,234<span class="visually-hidden"> stars</span></span> <span class="star-btn">');
    expect(site.renderPage(layout, page, 0)).toContain('<span class="star-count"><span class="star-emoji" aria-hidden="true">⭐️</span>0<span class="visually-hidden"> stars</span></span>');
  });

  it('shows no bubble without a count, but keeps the link', () => {
    for (const html of [site.renderPage(layout, page), site.renderPage(layout, page, null)]) {
      expect(html).not.toContain('star-count">');
      expect(html).toContain('href="https://github.com/serpiff/serpiff"');
      expect(html).toContain('Give us a star!');
    }
  });

  it('builds every page with the count, without going to the network', () => {
    const pages = site.buildPages({ siteSrc: path.join(root, 'site'), legalDir: path.join(root, 'legal'), starCount: 7 });
    for (const html of pages.values()) expect(html).toContain('<span class="star-count"><span class="star-emoji" aria-hidden="true">⭐️</span>7<span class="visually-hidden"> stars</span></span>');
  });

  it('calls the repository API with the JSON accept header', async () => {
    const f = vi.fn(async () => Response.json({ stargazers_count: 3 }));
    expect(await site.fetchStarCount(f as unknown as typeof fetch)).toBe(3);
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.github.com/repos/serpiff/serpiff');
    expect(init.headers).toEqual({ Accept: 'application/vnd.github+json' });
  });

  it('shows no bubble for a negative or fractional count', () => {
    for (const n of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(site.starCountHtml(n)).toBe('');
  });

  it('reads SERPIFF_STAR_COUNT only when it is a non-negative integer string', () => {
    expect(site.parseStarCountEnv('1234')).toBe(1234);
    expect(site.parseStarCountEnv('0')).toBe(0);
    for (const v of [undefined, '', '-1', '1.5', 'abc', '12abc', ' 5', '99999999999999999999']) expect(site.parseStarCountEnv(v)).toBeNull();
  });

  it('returns null and warns when the request fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bad = [
      async () => new Response('', { status: 403 }),
      async () => Response.json({ stargazers_count: 'x' }),
      async () => { throw new Error('offline'); },
      async () => new Response('<html>', { status: 200 }),
      async () => Response.json(null),
      async () => Response.json({ stargazers_count: -1 }),
      async () => Response.json({ stargazers_count: 1.5 }),
    ];
    for (const f of bad) expect(await site.fetchStarCount(f as typeof fetch)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(bad.length);
    expect(await site.fetchStarCount((async () => Response.json({ stargazers_count: 5 })) as typeof fetch)).toBe(5);
    warn.mockRestore();
  });
});

describe('dmg direct link', () => {
  // The release workflow of the public repository. In noi/serpiff it is kept as
  // public/.github/workflows/release.yml (the private .github/workflows/ is not
  // published); scripts/export-public.sh moves it to .github/workflows/release.yml,
  // which is where it is in the exported tree that the tests also run in.
  const privateYml = path.join(root, 'public', '.github', 'workflows', 'release.yml');
  const releaseYml = fs.readFileSync(
    fs.existsSync(privateYml) ? privateYml : path.join(root, '.github', 'workflows', 'release.yml'),
    'utf8',
  );

  it('links to the fixed-name dmg that release.yml attaches', () => {
    expect(site.DOWNLOAD_URL).toBe(`https://github.com/serpiff/serpiff/releases/latest/download/${site.DMG_FILE_NAME}`);
    expect(releaseYml).toContain(`"$RUNNER_TEMP/${site.DMG_FILE_NAME}"`);
    expect(fs.readFileSync(path.join(siteDir, 'index.html'), 'utf8')).toContain(`href="${site.DOWNLOAD_URL}"`);
  });

  it('is not matched by the dmg pattern in install.sh', () => {
    const script = fs.readFileSync(path.join(root, 'scripts', 'install.sh'), 'utf8');
    const m = /select\(\.name \| test\("([^"]+)"\)\)/.exec(script);
    expect(m, 'dmg pattern in install.sh').not.toBeNull();
    // jq の正規表現（Oniguruma）の `[.]` などは JavaScript でも同じ意味
    const re = new RegExp(m![1]);
    expect(re.test('serpiff_0.1.0_aarch64.dmg')).toBe(true);
    expect(re.test(site.DMG_FILE_NAME)).toBe(false);
  });
});

describe('install.ps1', () => {
  const ps1 = fs.readFileSync(path.join(root, 'scripts', 'install.ps1'), 'utf8');
  const privateYml = path.join(root, 'public', '.github', 'workflows', 'release.yml');
  const releaseYml = fs.readFileSync(
    fs.existsSync(privateYml) ? privateYml : path.join(root, '.github', 'workflows', 'release.yml'),
    'utf8',
  );
  const oneLiner = 'gh release download -R serpiff/serpiff -p install.ps1 -O - | Out-String | iex';
  const code = ps1.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n');

  it('is ASCII only, within 78 columns, with LF line ends (Windows PowerShell 5.1 and Out-String)', () => {
    expect([...ps1].filter((c) => c !== '\n' && (c < ' ' || c > '~'))).toEqual([]);
    expect(ps1).not.toContain('\r');
    const long = ps1.split('\n').filter((l) => l.length > 78);
    expect(long).toEqual([]);
  });

  it('does not exit the shell or set globals (it runs with iex in the session of the user)', () => {
    expect(code).not.toMatch(/\bexit\b/i);
    expect(code).not.toMatch(/\$global:/i);
    expect(code).not.toMatch(/\$script:/i);
  });

  it('picks the setup.exe and not its .sig', () => {
    const m = /\$AssetPattern = '([^']+)'/.exec(ps1);
    expect(m, 'asset pattern in install.ps1').not.toBeNull();
    const re = new RegExp(m![1]);
    expect(re.test('serpiff_0.7.0_x64-setup.exe')).toBe(true);
    expect(re.test('serpiff_0.7.0_x64-setup.exe.sig')).toBe(false);
  });

  it('is attached to the release, with the one-liner in the READMEs and the release notes', () => {
    // Whole lines, so that a comment does not match: the sparse checkout, then the copy.
    expect(releaseYml).toMatch(/^ +scripts\/install\.ps1$/m);
    expect(releaseYml).toMatch(/^ +cp src\/scripts\/install\.ps1 dist\/install\.ps1$/m);
    expect(releaseYml).toContain("'install.ps1'");
    expect(releaseYml).toContain(oneLiner);
    for (const name of ['README.md', 'README-ja.md']) {
      expect(fs.readFileSync(path.join(root, 'site', name), 'utf8'), name).toContain(oneLiner);
    }
  });
});

describe('install section', () => {
  it('has CSS-only tabs with the one-liner selected by default', () => {
    const html = fs.readFileSync(path.join(siteDir, 'index.html'), 'utf8');
    expect(html).toContain('<section id="install">');
    expect(html).toMatch(/<input type="radio" name="install" id="tab-oneliner" checked>/);
    expect(html).toContain('gh release download -R serpiff/serpiff -p install.sh -O - | sh');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);
  });

  it('has a Windows tab that the CSS shows, with the PowerShell one-liner, in both languages', () => {
    const oneLiner = 'gh release download -R serpiff/serpiff -p install.ps1 -O - | Out-String | iex';
    for (const rel of ['index.html', 'en/index.html']) {
      const html = fs.readFileSync(path.join(siteDir, rel), 'utf8');
      expect(html, rel).toContain('<input type="radio" name="install" id="tab-windows">');
      // From the panel's start to the next panel or the end of the tabs, so a nested <div> does not cut it short.
      const start = html.indexOf('<div class="tab-panel" id="panel-windows">');
      expect(start, `${rel} panel-windows`).toBeGreaterThan(-1);
      const panel = html.slice(start, html.indexOf('</section>', start));
      expect(panel, rel).toContain(oneLiner);
      expect(panel, rel).toContain(`href="${site.RELEASES_URL}"`);
      expect(html, rel).toContain(`href="${site.DOWNLOAD_URL}"`);
    }
    const css = fs.readFileSync(path.join(siteDir, 'style.css'), 'utf8');
    expect(css).toContain('#tab-windows:checked ~ #panel-windows');
  });
});

describe('README images', () => {
  const readmes = () => site.README_FILES.map((name: string) => ({ name, text: fs.readFileSync(path.join(root, 'site', name), 'utf8') }));
  const readme = () => readmes()[0].text;

  it('copies them to img/readme under their own names, and nowhere else', () => {
    const names = site.README_IMAGES.map((p: string) => path.basename(p)).sort();
    expect(names).toHaveLength(20);
    expect(fs.readdirSync(path.join(siteDir, 'img')).sort()).toEqual(['readme']);
    expect(fs.readdirSync(path.join(siteDir, 'img', 'readme')).sort()).toEqual(names);
    expect(walk(siteDir).filter((f) => /\.(gif|png)$/.test(f) && !f.startsWith('img/readme'))).toEqual(['favicon.png', 'icon.png', 'og.png']);
  });

  it('are exactly the ones both READMEs (English and Japanese) refer to by absolute URL', () => {
    expect(site.README_FILES).toEqual(['README.md', 'README-ja.md']);
    for (const { name, text } of readmes()) {
      const urls = site.siteUrlsIn(text).filter((u: string) => u.startsWith(site.README_IMAGE_URL_PREFIX));
      expect(urls.length, name).toBeGreaterThan(0);
      for (const u of urls) expect(fs.existsSync(path.join(siteDir, site.outputFileForUrl(u))), `${name}: ${u}`).toBe(true);
      expect(urls.map((u: string) => path.basename(u)).sort(), name).toEqual(site.README_IMAGES.map((p: string) => path.basename(p)).sort());
      expect(text, name).not.toMatch(/\]\((?!https?:|#)|src="(?!https:)|srcset="(?!https:)/);
    }
  });

  it('link to each other and to the integrations READMEs in the same language', () => {
    const [en, ja] = readmes().map((r: { text: string }) => r.text);
    expect(en).toContain('English | [日本語](https://github.com/serpiff/serpiff/blob/main/README-ja.md)');
    expect(ja).toContain('[English](https://github.com/serpiff/serpiff/blob/main/README.md) | 日本語');
    // The Claude Code mod is published from its own repository (design.md §35).
    expect(en).toContain('https://github.com/serpiff/claude-plugin/blob/main/README.md)');
    expect(ja).toContain('https://github.com/serpiff/claude-plugin/blob/main/README-ja.md)');
    expect(ja).not.toContain('/claude-plugin/blob/main/README.md');
    for (const dir of ['chrome']) {
      expect(en).toContain(`https://github.com/serpiff/serpiff/blob/main/integrations/${dir}/README.md)`);
      expect(ja).toContain(`https://github.com/serpiff/serpiff/blob/main/integrations/${dir}/README-ja.md)`);
      expect(ja).not.toContain(`/integrations/${dir}/README.md`);
    }
    expect(en).not.toMatch(/https:\/\/serpiff\.com\/(?!en\/|legal\/|img\/)/);
    for (const m of en.matchAll(/\[([^\]]*)\]\(https:\/\/serpiff\.com\/legal\/[a-z]+\)/g)) expect(m[1]).toContain('(Japanese)');
  });

  it('fails the build when the README and the copied images disagree', () => {
    expect(() => site.checkReadmeImages(readme())).not.toThrow();
    expect(() => site.checkReadmeImages(`${readme()}\nhttps://serpiff.com/img/readme/nope.gif`)).toThrow(/nope\.gif/);
    expect(() => site.checkReadmeImages(readme().replaceAll('/viewed-dark.gif', '/x.gif'))).toThrow(/x\.gif/);
    expect(() => site.checkReadmeImages(readme().replaceAll('/viewed-dark.gif', '/x.gif'), undefined, 'site/README-ja.md')).toThrow(/site\/README-ja\.md/);
  });
});

describe('outputFileForUrl', () => {
  it('maps URLs the way GitHub Pages does', () => {
    expect(site.outputFileForUrl('https://serpiff.com')).toBe('index.html');
    expect(site.outputFileForUrl('https://serpiff.com/')).toBe('index.html');
    expect(site.outputFileForUrl('https://serpiff.com/legal/eula')).toBe('legal/eula.html');
  });
});

describe('built output', () => {
  it('has a file for every serpiff.com URL used by the app and the documents', () => {
    const sources = [
      'site/README.md',
      'site/README-ja.md',
      ...fs.readdirSync(path.join(root, 'legal')).map((f) => `legal/${f}`),
    ];
    const urls = new Set<string>();
    for (const rel of sources) {
      for (const u of site.siteUrlsIn(fs.readFileSync(path.join(root, rel), 'utf8'))) urls.add(u);
    }
    expect(urls.size).toBeGreaterThanOrEqual(4);
    for (const url of urls) {
      const file = site.outputFileForUrl(url);
      expect(fs.existsSync(path.join(siteDir, file)), `${url} -> ${file}`).toBe(true);
    }
  });

  it('has CNAME and .nojekyll, and the README outside the served site', () => {
    expect(fs.readFileSync(path.join(siteDir, 'CNAME'), 'utf8').trim()).toBe('serpiff.com');
    expect(fs.existsSync(path.join(siteDir, '.nojekyll'))).toBe(true);
    expect(fs.existsSync(path.join(siteDir, 'README.md'))).toBe(false);
    for (const name of ['README.md', 'README-ja.md']) {
      expect(fs.readFileSync(path.join(repoDir, name), 'utf8')).toBe(fs.readFileSync(path.join(root, 'site', name), 'utf8'));
    }
  });

  it('puts the CHANGELOGs next to the READMEs for the repository, not in the served site', () => {
    expect(site.CHANGELOG_FILES).toEqual(['CHANGELOG.md', 'CHANGELOG-ja.md']);
    for (const name of site.CHANGELOG_FILES) {
      expect(fs.readFileSync(path.join(repoDir, name), 'utf8')).toBe(fs.readFileSync(path.join(root, name), 'utf8'));
      expect(fs.existsSync(path.join(siteDir, name)), name).toBe(false);
    }
  });

  it('puts the issue forms under site-repo/ISSUE_TEMPLATE (no .git* path), not in the served site', () => {
    expect(site.ISSUE_TEMPLATE_FILES).toEqual(['bug_report.yml', 'feature_request.yml']);
    const labels: Record<string, string> = { 'bug_report.yml': 'bug', 'feature_request.yml': 'enhancement' };
    for (const name of site.ISSUE_TEMPLATE_FILES) {
      const text = fs.readFileSync(path.join(repoDir, 'ISSUE_TEMPLATE', name), 'utf8');
      expect(text).toBe(fs.readFileSync(path.join(root, 'site', 'ISSUE_TEMPLATE', name), 'utf8'));
      expect(text).toContain(`labels: [${labels[name]}]`);
      // アプリの URL の query が埋める項目（web/ のフィードバックのメニューと揃える）
      for (const id of ['version', 'os', 'launch']) expect(text, `${name} ${id}`).toMatch(new RegExp(`^  - type: input\\n    id: ${id}$`, 'm'));
    }
    expect(walk(siteDir).filter((f) => f.endsWith('.yml'))).toEqual([]);
    expect(walk(repoDir).filter((f) => f.split('/').some((p) => p.startsWith('.git')))).toEqual([]);
  });

  it('links the CHANGELOGs to each other by absolute URL (shown on both the private and the public repository)', () => {
    const en = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
    const ja = fs.readFileSync(path.join(root, 'CHANGELOG-ja.md'), 'utf8');
    expect(en).toContain('English | [日本語](https://github.com/serpiff/serpiff/blob/main/CHANGELOG-ja.md)');
    expect(ja).toContain('[English](https://github.com/serpiff/serpiff/blob/main/CHANGELOG.md) | 日本語');
    for (const text of [en, ja]) {
      for (const [, href] of text.matchAll(/\]\(([^)]*)\)/g)) expect(href).toMatch(/^https:\/\//);
    }
  });

  it('loads nothing external and runs no script', () => {
    for (const rel of walk(siteDir).filter((f) => f.endsWith('.html'))) {
      const html = fs.readFileSync(path.join(siteDir, rel), 'utf8');
      // 自前の小さな JS だけ（インラインの script は無く、src は同じサイトの /carousel.js だけ）
      for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) {
        expect(tag, rel).toBe('<script src="/carousel.js" defer>');
        expect(['index.html', 'en/index.html']).toContain(rel);
      }
      expect(html, rel).not.toMatch(/<script(?![^>]*\bsrc=)/i);
      // 外へ読みに行かない。例外は、トップの 2 ページの hreflang の案内（rel="alternate"。ブラウザは読み込まない）で、serpiff.com の絶対 URL だけ
      // canonical（rel="canonical"）も同じで、ブラウザは読み込まない
      const loaded = html
        .replace(/<link rel="alternate" hreflang="[a-z-]+" href="https:\/\/serpiff\.com\/(?:en\/)?">/g, '')
        .replace(/<link rel="canonical" href="https:\/\/serpiff\.com\/[a-z/]*">/g, '');
      expect(loaded, rel).not.toMatch(/<(?:img|link|source|iframe|video|audio|object|embed)\b[^>]*\b(?:src|href|data)=["']?(?:https?:)?\/\//i);
      expect(html, rel).not.toMatch(/\bsrcset=["']?[^"'>]*(?:https?:)?\/\//i);
      expect(html, rel).not.toMatch(/<style|\bstyle=|url\(/i);
    }
    const js = fs.readFileSync(path.join(siteDir, 'carousel.js'), 'utf8');
    expect(js).not.toMatch(/https?:/);
    expect(js).not.toMatch(/fetch\(|XMLHttpRequest|sendBeacon|WebSocket|localStorage|sessionStorage|document\.cookie|import\(/);
    const css = fs.readFileSync(path.join(siteDir, 'style.css'), 'utf8');
    expect(css).not.toMatch(/@import/);
    // url() は同じサイトの背景の蛇のマーク（ライトとダーク）だけ（外へは出ない）
    expect(css.match(/url\([^)]*\)/g) ?? []).toEqual(['url(/mark-light.svg)', 'url(/mark-dark.svg)']);
  });
});

// 検索と共有（design.md §17「検索と共有」）
describe('search and sharing metadata', () => {
  const read = (rel: string) => fs.readFileSync(path.join(siteDir, rel), 'utf8');
  const pageFiles = () => walk(siteDir).filter((f) => f.endsWith('.html') && f !== '404.html');
  const head = (html: string) => html.slice(0, html.indexOf('</head>'));
  const meta = (html: string, prop: string) => [...head(html).matchAll(new RegExp(`<meta (?:property|name)="${prop}" content="([^"]*)">`, 'g'))].map((m) => m[1]);
  const canonical = (html: string) => [...head(html).matchAll(/<link rel="canonical" href="([^"]*)">/g)].map((m) => m[1]);
  const sitemapUrls = () => [...read('sitemap.xml').matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
  // PNG の IHDR（8 バイトの署名、長さと種類の 8 バイトの次）から幅と高さ
  const pngSize = (buf: Buffer) => ({ width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) });

  it('has a canonical equal to og:url on every page but 404, and lists it in the sitemap', () => {
    expect(pageFiles().sort()).toEqual(Object.keys(site.CANONICAL_URLS).sort());
    for (const rel of pageFiles()) {
      const html = read(rel);
      expect(canonical(html), rel).toEqual([site.CANONICAL_URLS[rel]]);
      expect(meta(html, 'og:url'), rel).toEqual(canonical(html));
      expect(sitemapUrls(), rel).toContain(canonical(html)[0]);
    }
  });

  it('keeps the canonical URLs in their written form', () => {
    expect(Object.values(site.CANONICAL_URLS)).toEqual([
      'https://serpiff.com/',
      'https://serpiff.com/en/',
      'https://serpiff.com/legal/eula',
      'https://serpiff.com/legal/privacy',
      'https://serpiff.com/legal/tokushoho',
    ]);
  });

  it('lists in the sitemap exactly the pages but 404, each pointing at a built file', () => {
    expect(sitemapUrls().sort()).toEqual(pageFiles().map((rel) => canonical(read(rel))[0]).sort());
    expect(new Set(sitemapUrls()).size).toBe(sitemapUrls().length);
    for (const url of sitemapUrls()) {
      const file = site.outputFileForUrl(url);
      expect(pageFiles(), url).toContain(file);
    }
  });

  it('writes a sitemap without lastmod or hreflang', () => {
    const xml = read('sitemap.xml');
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n')).toBe(true);
    expect(xml).not.toMatch(/lastmod|hreflang|xhtml/);
  });

  it('writes robots.txt that allows everything and points at the sitemap', () => {
    expect(read('robots.txt')).toBe('User-agent: *\nAllow: /\n\nSitemap: https://serpiff.com/sitemap.xml\n');
  });

  it('serves og.png at 1200x630 and every page says so', () => {
    const png = fs.readFileSync(path.join(siteDir, 'og.png'));
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect(pngSize(png)).toEqual({ width: 1200, height: 630 });
    for (const rel of pageFiles()) {
      const html = read(rel);
      expect(meta(html, 'og:image'), rel).toEqual(['https://serpiff.com/og.png']);
      expect(meta(html, 'og:image:width'), rel).toEqual(['1200']);
      expect(meta(html, 'og:image:height'), rel).toEqual(['630']);
      expect(meta(html, 'og:image:alt'), rel).toEqual(['serpiff']);
    }
  });

  it('repeats the title and the description, and fills the fixed tags', () => {
    for (const rel of pageFiles()) {
      const html = read(rel);
      expect(meta(html, 'og:title'), rel).toEqual([/<title>([^<]*)<\/title>/.exec(html)![1]]);
      expect(meta(html, 'og:description'), rel).toEqual(meta(html, 'description'));
      expect(meta(html, 'og:type'), rel).toEqual(['website']);
      expect(meta(html, 'og:site_name'), rel).toEqual(['serpiff']);
      expect(meta(html, 'twitter:card'), rel).toEqual(['summary_large_image']);
      expect(meta(html, 'twitter:site'), rel).toEqual([]);
    }
  });

  it('sets og:locale to the page language and the alternate only on the two home pages', () => {
    for (const rel of pageFiles()) {
      const html = read(rel);
      const en = rel === 'en/index.html';
      expect(meta(html, 'og:locale'), rel).toEqual([en ? 'en_US' : 'ja_JP']);
      expect(meta(html, 'og:locale:alternate'), rel).toEqual(rel === 'index.html' || en ? [en ? 'ja_JP' : 'en_US'] : []);
    }
  });

  it('puts neither canonical nor OGP on 404', () => {
    const h = head(read('404.html'));
    expect(h).not.toMatch(/canonical|og:|twitter:/);
  });

  it('escapes the values', () => {
    const layout = fs.readFileSync(path.join(root, 'site', 'layout.html'), 'utf8');
    const html = site.renderPage(layout, { title: 'a "b" & c', description: '<d>', body: '', canonical: 'https://serpiff.com/x' });
    expect(html).toContain('<meta property="og:title" content="a &quot;b&quot; &amp; c">');
    expect(html).toContain('<meta property="og:description" content="&lt;d&gt;">');
  });
});

describe('feature carousel', () => {
  const html = () => fs.readFileSync(path.join(siteDir, 'index.html'), 'utf8');
  const css = () => fs.readFileSync(path.join(siteDir, 'style.css'), 'utf8');

  it('has 6 slides with a hidden mock and 6 dots', () => {
    const h = html();
    expect(h.match(/<li class="slide">/g)).toHaveLength(6);
    expect(h.match(/<div class="mock [^"]*" aria-hidden="true">/g)).toHaveLength(6);
    expect(h).toMatch(/<div class="dots" aria-hidden="true">(?:<span><\/span>){6}<\/div>/);
  });

  it('moves with CSS only, pauses on hover, and stays still for reduced motion', () => {
    const c = css();
    expect(c).toContain('prefers-reduced-motion');
    expect(c).toContain('@keyframes track');
    expect(c).toMatch(/:hover[^{]*\{[^}]*animation-play-state:\s*paused/);
  });

  it('loads carousel.js only on the top page', () => {
    expect(html()).toContain('<script src="/carousel.js" defer></script>');
    expect(fs.existsSync(path.join(siteDir, 'carousel.js'))).toBe(true);
    expect(fs.readFileSync(path.join(siteDir, '404.html'), 'utf8')).not.toContain('<script');
  });

  it('does not use the README images', () => {
    expect(html()).not.toContain('docs/images');
    expect(css()).not.toContain('docs/images');
  });
});

describe('languages (Japanese and English pages)', () => {
  const read = (rel: string) => fs.readFileSync(path.join(siteDir, rel), 'utf8');
  const ja = () => read('index.html');
  const en = () => read('en/index.html');
  // <body> の中のうち、ヘッダーの切り替えのリンクを除いた部分
  const enBody = () => en().replace(/<a class="lang-link"[^>]*>[^<]*<\/a>/, '');
  const ids = (html: string) => [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]).sort();
  const hreflangs = (html: string) => [...html.matchAll(/<link rel="alternate" hreflang="([^"]+)" href="([^"]+)">/g)].map((m) => [m[1], m[2]]);

  it('builds en/index.html with its own <html lang>', () => {
    expect(ja()).toContain('<html lang="ja">');
    expect(en()).toContain('<html lang="en">');
    expect(en()).toContain('<title>serpiff - ');
  });

  it('keeps the same ids in both languages, and the same slides and sections', () => {
    expect(ids(en())).toEqual(ids(ja()));
    expect(ids(ja())).toEqual(expect.arrayContaining(['pricing', 'install', 'languages', 'tab-oneliner', 'tab-manual', 'panel-oneliner', 'panel-manual']));
    expect(en().match(/<section\b/g)).toHaveLength(ja().match(/<section\b/g)!.length);
    expect(en().match(/<li class="slide">/g)).toHaveLength(6);
    expect(en().match(/<div class="mock [^"]*" aria-hidden="true">/g)).toHaveLength(6);
    expect(en()).toMatch(/<div class="dots" aria-hidden="true">(?:<span><\/span>){6}<\/div>/);
    expect(en()).toContain('<script src="/carousel.js" defer></script>');
    expect(en()).toContain(`href="${site.DOWNLOAD_URL}"`);
    expect(en()).toContain('gh release download -R serpiff/serpiff -p install.sh -O - | sh');
  });

  it('puts the three hreflang links on the two top pages only', () => {
    const want = [
      ['ja', 'https://serpiff.com/'],
      ['en', 'https://serpiff.com/en/'],
      ['x-default', 'https://serpiff.com/en/'],
    ];
    expect(hreflangs(ja())).toEqual(want);
    expect(hreflangs(en())).toEqual(want);
    for (const rel of walk(siteDir).filter((f) => f.endsWith('.html') && f !== 'index.html' && f !== 'en/index.html')) {
      expect(read(rel), rel).not.toContain('hreflang="ja"');
      expect(read(rel), rel).not.toContain('rel="alternate"');
    }
  });

  it('links to the other language from the header of every page', () => {
    expect(ja()).toContain('<a class="lang-link" href="/en/" lang="en" hreflang="en">English</a>');
    expect(en()).toContain('<a class="lang-link" href="/" lang="ja" hreflang="ja">日本語</a>');
    for (const rel of walk(siteDir).filter((f) => f.endsWith('.html') && f !== 'en/index.html')) {
      expect(read(rel), rel).toContain('<a class="lang-link" href="/en/" lang="en" hreflang="en">English</a>');
    }
    expect(en()).toContain('<a class="brand" href="/en/">');
    expect(ja()).toContain('<a class="brand" href="/">');
  });

  it('has no Japanese characters left in the English page except the switch link', () => {
    expect(enBody().match(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]+/gu)).toBeNull();
    expect(en()).toContain('日本語');
  });

  it('points the links inside the English page to /en/, and legal documents are marked Japanese', () => {
    const body = en().slice(en().indexOf('<main'), en().indexOf('</main>'));
    const hrefs = [...body.matchAll(/\bhref="([^"]+)"/g)].map((m) => m[1]);
    for (const h of hrefs.filter((h) => h.startsWith('/') && !h.startsWith('/legal/'))) expect(h, h).toMatch(/^\/en\/(?:#|$)/);
    expect(body).toContain('href="/en/#install"');
    expect(ja()).toContain('href="/#install"');
    expect(en()).toContain('<a href="/legal/eula">License Agreement (Japanese)</a>');
    expect(en()).toContain('<a href="/legal/privacy">Privacy Policy (Japanese)</a>');
    expect(en()).toContain('<a href="/legal/tokushoho">Legal Notice (Japanese)</a>');
    expect(ja()).toContain('<a href="/legal/eula">使用許諾契約書</a>');
  });

  it('keeps the Star button text in both languages', () => {
    for (const html of [ja(), en()]) {
      expect(html).toContain('<span class="star-long">Give us a star!</span><span class="star-short">Star</span>');
    }
  });

  it('writes the 404 page in both languages with one <h1> and the Japanese layout', () => {
    const html = read('404.html');
    expect(html).toContain('<html lang="ja">');
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html).toContain('<title>ページが見つかりません / Page not found - serpiff</title>');
    expect(html).toContain('<div lang="en">');
    expect(html).toContain('Go back to the <a href="/en/">serpiff home page</a>.');
    expect(html).toContain('<a href="/">serpiffのトップページ</a>');
  });

  it('keeps the legal pages in the Japanese layout', () => {
    for (const rel of ['legal/eula.html', 'legal/privacy.html', 'legal/tokushoho.html']) {
      expect(read(rel), rel).toContain('<html lang="ja">');
    }
  });

  it('builds the pages in the same set of paths', () => {
    const pages = site.buildPages({ siteSrc: path.join(root, 'site'), legalDir: path.join(root, 'legal') });
    expect([...pages.keys()]).toEqual(['index.html', 'en/index.html', '404.html', 'legal/eula.html', 'legal/privacy.html', 'legal/tokushoho.html']);
  });

  it('puts the visually hidden stars word of the page language in the star bubble', () => {
    const pages = site.buildPages({ siteSrc: path.join(root, 'site'), legalDir: path.join(root, 'legal'), starCount: 7 });
    expect(pages.get('en/index.html')).toContain('<span class="star-count"><span class="star-emoji" aria-hidden="true">⭐️</span>7<span class="visually-hidden"> stars</span></span>');
  });
});
