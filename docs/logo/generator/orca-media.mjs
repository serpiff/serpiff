// The images of the Orca plugin's page on orca.dev (integrations/orca/media/, named by orca-plugin.json's icon, cover
// and screenshots), made from the README's pictures and the logo files:
//   icon.png                  256x256, serpiff-avatar-light.png shrunk with sips
//   cover.png                 1600x1000: the snake mark tiled faintly (as in serpiff-og.png, 1.333 times larger), the glass
//                             wordmark on a card at the left with "+ GitHub review in Orca" under it, and the multi-level
//                             peek (frame 112 of docs/images/peek-light.gif) at the right
//   screenshot-*.png (6)      1600x1000: the same background with a README picture (docs/images/*-light.*) centred on it
//                             as a card with a shadow, scaled by at most 1.15; `crop` shows only the top part of the picture
// A GIF's frame comes from gif-frame.swift (ImageIO composes the frame). Headless Chrome draws the pictures. The cover's
// text is outlined from JetBrains Mono Medium (the words) and SemiBold (the +) with opentype.js, like the wordmark in
// export.mjs, so a font version or an installed font cannot change the letters. See ../README.md ("作り直し方" 9.).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const opentype = require('opentype.js');
const root = path.join(here, '..', '..', '..');
const LOGO_DIR = path.join(here, '..');
const IMAGES = path.join(root, 'docs', 'images');
const OUT_DIR = path.join(root, 'integrations', 'orca', 'media');
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const MEDIUM = process.env.JETBRAINS_MONO_MEDIUM ?? path.join(here, 'fonts', 'JetBrainsMono-Medium.ttf');
const SEMIBOLD = process.env.JETBRAINS_MONO_SEMIBOLD ?? path.join(here, 'fonts', 'JetBrainsMono-SemiBold.ttf');
const OW = 1600, OH = 1000;

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
let SWIFTC = '';
try { SWIFTC = run('xcrun', ['--find', 'swiftc']).trim(); } catch { /* reported below */ }
for (const [what, p] of [['swiftc (Xcode)', SWIFTC], ['Google Chrome (or set CHROME)', CHROME]]) {
  if (!p || !fs.existsSync(p)) { console.error(`${what} not found: ${p}`); process.exit(1); }
}
for (const [name, variable, p] of [['Medium', 'JETBRAINS_MONO_MEDIUM', MEDIUM], ['SemiBold', 'JETBRAINS_MONO_SEMIBOLD', SEMIBOLD]]) {
  if (!fs.existsSync(p)) { console.error(`font not found: ${p}\nput JetBrainsMono-${name}.ttf there or set ${variable} (see README.md)`); process.exit(1); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'serpiff-orca-media-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));   // also on a failure
const wrote = (file) => console.log('wrote', path.relative(process.cwd(), file));
const n = (v) => +v.toFixed(2);
const pngSize = (file) => { const b = fs.readFileSync(file); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };   // IHDR

fs.mkdirSync(OUT_DIR, { recursive: true });

const mark = fs.readFileSync(path.join(LOGO_DIR, 'serpiff-icon-light.svg'), 'utf8').match(/<svg [^>]*>([\s\S]*)<\/svg>/)[1];
const wordmarkFile = 'serpiff-wordmark-light-glass.png';
fs.copyFileSync(path.join(LOGO_DIR, wordmarkFile), path.join(tmp, wordmarkFile));

// The ground and the card shadow, shared by the cover and the screenshots: white, the mark tiled faintly (scale 0.667,
// opacity 0.06, two to a 176px tile), and the shadow filter `sh`. `body` is drawn over it; `defs` goes in <defs>.
const page = (defs, body) => `<!doctype html><html><body style="margin:0"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${OW} ${OH}" width="${OW}" height="${OH}" style="display:block">`
  + `<defs><g id="mark" transform="scale(0.667)">${mark}</g>`
  + `<pattern id="tile" width="176" height="176" patternUnits="userSpaceOnUse"><use href="#mark"/><use href="#mark" x="88" y="88"/></pattern>`
  + `<filter id="sh" x="-10%" y="-10%" width="120%" height="125%"><feDropShadow dx="0" dy="12" stdDeviation="18" flood-color="#1f2328" flood-opacity="0.16"/></filter>${defs}</defs>`
  + `<rect width="${OW}" height="${OH}" fill="#ffffff"/><rect width="${OW}" height="${OH}" fill="url(#tile)" opacity="0.06"/>${body}</svg></body></html>\n`;

// A picture as a rounded card with a shadow and a border; `crop` (px of the picture from its top) shows only that much.
const card = (id, href, x, y, w, h, shownH) => {
  const rect = (extra) => `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(shownH)}" rx="14" ${extra}/>`;
  return { defs: `<clipPath id="rc-${id}">${rect('')}</clipPath>`,
    body: rect('fill="#ffffff" filter="url(#sh)"')
      + `<g clip-path="url(#rc-${id})"><image href="${href}" x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" preserveAspectRatio="none"/></g>`
      + rect('fill="none" stroke="#d1d9e0"') };
};

const shoot = (html, name, out) => {
  const file = path.join(tmp, `${name}.html`);
  fs.writeFileSync(file, html);
  run(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-color-profile=srgb', '--force-device-scale-factor=1',
    '--virtual-time-budget=3000', `--window-size=${OW},${OH}`, `--screenshot=${out}`, 'file://' + file]);
  wrote(out);
};

// A source picture in tmp: a PNG as it is, or one frame of a GIF.
let gifFrame = '';
const source = (name, file, frame) => {
  const dest = path.join(tmp, `src-${name}.png`);
  if (frame === undefined) { fs.copyFileSync(file, dest); return dest; }
  if (!gifFrame) {
    gifFrame = path.join(tmp, 'gif-frame');
    run('xcrun', ['swiftc', '-O', '-o', gifFrame, path.join(here, 'gif-frame.swift')]);
  }
  run(gifFrame, [file, String(frame), dest]);
  return dest;
};

// 1. icon: the org avatar, shrunk
{
  const out = path.join(OUT_DIR, 'icon.png');
  run('sips', ['-z', '256', '256', path.join(LOGO_DIR, 'serpiff-avatar-light.png'), '--out', out]);
  wrote(out);
}

// 2. cover: the card with the wordmark (artwork 420 wide) and the line "+ GitHub review in Orca" at the left, the peek at the right
{
  // Where the artwork sits in the wordmark PNG: glass.mjs's PAD ({ x: 40, top: 16, bottom: 72 }) around an artwork FIT = 860
  // wide, which makes the PNG 940x285. Copied here, so a changed PNG size means glass.mjs changed and this must follow.
  const W = 940, H = 285, artX = 40, artY = 16, artW = 860, artH = H - 16 - 72;
  const [pngW, pngH] = pngSize(path.join(LOGO_DIR, wordmarkFile));
  if (pngW !== W || pngH !== H) { console.error(`${wordmarkFile} is ${pngW}x${pngH}, not ${W}x${H}: glass.mjs changed its padding or size, update the copy in the cover`); process.exit(1); }
  const s = 420 / artW;
  const cardW = 420 + 90, cardH = artH * s + 84, cx = 64, gap = 40, textH = 44;
  const cy = (OH - (cardH + gap + textH)) / 2;
  const mid = cx + cardW / 2, base = cy + cardH + gap + 32;
  const medium = opentype.parse(fs.readFileSync(MEDIUM).buffer.slice(0));
  const semibold = opentype.parse(fs.readFileSync(SEMIBOLD).buffer.slice(0));
  const label = 'GitHub review in Orca';
  const labelW = medium.getAdvanceWidth(label, 30);
  const text = (font, str, x, fill) => `<path fill="${fill}" d="${font.getPath(str, x, base, 30).toPathData(2)}"/>`;
  const peek = source('peek', path.join(IMAGES, 'peek-light.gif'), 112);
  const [pw, ph] = pngSize(peek);
  const sw = 880, sh = ph * sw / pw, sx = OW - sw - 64, sy = (OH - sh) / 2;
  const c = card('peek', 'src-peek.png', sx, sy, sw, sh, sh);
  const html = page(c.defs,
    `<rect x="${n(cx)}" y="${n(cy)}" width="${n(cardW)}" height="${n(cardH)}" rx="26" fill="#ededed"/>`
    + `<image href="${wordmarkFile}" x="${n(cx + 45 - artX * s)}" y="${n(cy + 42 - artY * s)}" width="${n(W * s)}" height="${n(H * s)}"/>`
    + `<rect x="${n(mid - 230)}" y="${n(base - 36)}" width="460" height="52" rx="10" fill="#dafbe1"/>`
    + text(semibold, '+', mid - 206, '#1a7f37')
    + text(medium, label, mid + 14 - labelW / 2, '#1f2328')
    + c.body);
  shoot(html, 'cover', path.join(OUT_DIR, 'cover.png'));
}

// 3. screenshots: [file, picture, GIF frame (from 0), crop (px of the picture from its top, 0 for all)]
const SHOTS = [
  ['viewed', 'viewed-light.gif', 36, 362],
  ['indent', 'indent-light.png', undefined, 0],
  ['since-viewed', 'since-viewed-light.gif', 15, 0],
  ['markdown', 'markdown-light.gif', 103, 345],
  ['storybook', 'storybook-light.png', undefined, 0],
  ['suggestions', 'suggestions-light.png', undefined, 0],
];
for (const [name, pic, frame, crop] of SHOTS) {
  const [w, h] = pngSize(source(name, path.join(IMAGES, pic), frame));
  const ch = crop || h;
  const s = Math.min(1440 / w, 880 / ch, 1.15), dw = w * s, dh = ch * s;
  const c = card(name, `src-${name}.png`, (OW - dw) / 2, (OH - dh) / 2, dw, h * s, dh);
  shoot(page(c.defs, c.body), `screenshot-${name}`, path.join(OUT_DIR, `screenshot-${name}.png`));
}
