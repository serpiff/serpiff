// Liquid Glass stills of the logo, rendered from crates/app/icons/icon.icon by Icon Composer's ictool (in Xcode,
// macOS only). Run after export.mjs, which writes icon.icon and the tight wordmark this script reads:
//   crates/app/icons/{32x32,128x128,128x128@2x,icon}.png, icon.icns, icon.ico   the app icon before macOS 26:
//                                            the glass icon on Apple's older grid (824 in 1024), through `tauri icon`
//   docs/logo/serpiff-avatar-light.png      the GitHub org avatar: the glass artwork on a square filled to the corners
//   docs/logo/serpiff-wordmark-{light,dark}-glass.png   the README header: the tight wordmark in glass, transparent
//   docs/logo/serpiff-og.png                the site's OGP image (1200x630), drawn by headless Chrome
//
// ictool always draws the icon's rounded background, and its dark renditions ignore the background colour. For
// a transparent picture the artwork is rendered over black and over white and the alpha is recovered from the
// difference (glass.swift). The dark wordmark is the Default rendition with the dark colours on the layers, since
// the Dark rendition cannot be put over two backgrounds; it looks almost the same as the Dark rendition of those colours.
// See README.md for the setup.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..', '..');
const LOGO_DIR = path.join(here, '..');
const APP_ICONS = path.join(root, 'crates', 'app', 'icons');
const ICON = path.join(APP_ICONS, 'icon.icon');
const ICTOOL = process.env.ICTOOL ?? '/Applications/Xcode.app/Contents/Applications/Icon Composer.app/Contents/Executables/ictool';
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const TAURI = path.join(root, 'web', 'node_modules', '.bin', 'tauri');
const BG = '#ededed';                 // the light card colour (export.mjs)
const README_WIDTH = 270;             // the wordmark's width in the README header (README.md, site/README*.md)

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
let SWIFTC = '';
try { SWIFTC = run('xcrun', ['--find', 'swiftc']).trim(); } catch { /* reported below */ }
for (const [what, p] of [['ictool (Xcode, or set ICTOOL)', ICTOOL], ['swiftc (Xcode)', SWIFTC], ['Google Chrome (or set CHROME)', CHROME], ['tauri (npm ci in web/)', TAURI]]) {
  if (!p || !fs.existsSync(p)) { console.error(`${what} not found: ${p}`); process.exit(1); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'serpiff-glass-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));   // also on a failure
const wrote = (file) => console.log('wrote', path.relative(process.cwd(), file));
const glass = path.join(tmp, 'glass');
run('xcrun', ['swiftc', '-O', '-o', glass, path.join(here, 'glass.swift')]);

// 1024x1024 PNG of an .icon. The design generation is pinned so a newer Xcode does not change the look silently.
const render = (icon, out) => {
  run(ICTOOL, [icon, '--export-image', '--output-file', out, '--platform', 'macOS', '--rendition', 'Default',
    '--width', '512', '--height', '512', '--scale', '2', '--design-generation', '27']);
  return out;
};

const base = JSON.parse(fs.readFileSync(path.join(ICON, 'icon.json'), 'utf8'));
const group = base.groups[0];
const darkOf = (layer) => layer['fill-specializations'].find(s => s.appearance === 'dark').value;
const solid = (hex) => ({ solid: 'srgb:' + [1, 3, 5].map(i => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(5)).join(',') + ',1.00000' });
const emptyLayer = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024"/>\n';

// Renders `layers` ({ name, svg, dark }) over black, white and both again with empty layers, and returns the
// artwork with its alpha (cropped to `crop` = [x, y, w, h] if given) at `out`, which is written only when the crop
// keeps the whole artwork. With `dark` the layers take their dark colour.
function matte(name, layers, dark, out, crop) {
  const renders = {};
  for (const bg of ['#000000', '#ffffff']) {
    for (const empty of [false, true]) {
      const dir = path.join(tmp, `${name}-${bg.slice(1)}${empty ? '-empty' : ''}.icon`);
      fs.mkdirSync(path.join(dir, 'Assets'), { recursive: true });
      const icon = {
        fill: solid(bg),
        groups: [{
          layers: layers.map(l => ({
            ...(dark ? { 'fill-specializations': [{ value: l.dark }] } : {}),
            'image-name': `${l.name}.svg`, name: l.name,
          })),
          shadow: group.shadow, translucency: group.translucency,
        }],
        'supported-platforms': base['supported-platforms'],
      };
      fs.writeFileSync(path.join(dir, 'icon.json'), JSON.stringify(icon, null, 2) + '\n');
      for (const l of layers) fs.writeFileSync(path.join(dir, 'Assets', `${l.name}.svg`), empty ? emptyLayer : l.svg);
      renders[`${bg}${empty}`] = render(dir, dir.replace(/\.icon$/, '.png'));
    }
  }
  const tmpOut = path.join(tmp, `${name}-matte.png`);
  const res = run(glass, ['matte', renders['#000000false'], renders['#fffffffalse'], renders['#000000true'], renders['#fffffftrue'],
    tmpOut, ...(crop ?? []).map(String)]).trim();
  if (crop && +res.split(' ').pop() > 1) { console.error(`${path.basename(out)}: the crop cuts the artwork (${res})`); process.exit(1); }
  fs.copyFileSync(tmpOut, out);
  return out;
}

// 1. app icon for macOS before 26 (and the site's favicon and touch icon): the glass icon at 824 in 1024
{
  run(glass, ['place', render(ICON, path.join(tmp, 'app.png')), path.join(tmp, 'app-grid.png'), '1024', '824']);
  const out = path.join(tmp, 'tauri');
  run(TAURI, ['icon', path.join(tmp, 'app-grid.png'), '-o', out]);
  for (const f of ['32x32.png', '128x128.png', '128x128@2x.png', 'icon.png', 'icon.icns', 'icon.ico']) {
    fs.copyFileSync(path.join(out, f), path.join(APP_ICONS, f));
    wrote(path.join(APP_ICONS, f));
  }
}

// 2. GitHub org avatar: GitHub rounds the corners itself, so the artwork goes on a square filled to the corners
{
  const layers = group.layers.map(l => ({ name: l.name, svg: fs.readFileSync(path.join(ICON, 'Assets', l['image-name']), 'utf8') }));
  const art = matte('avatar', layers, false, path.join(tmp, 'avatar-art.png'));
  const out = path.join(LOGO_DIR, 'serpiff-avatar-light.png');
  run(glass, ['place', art, out, '1024', '1024', BG]);
  wrote(out);
}

// 3. wordmark: the tight wordmark's snake, rows and letters as four layers of one glass group, 860 wide in 1024
// (the letters get the same rims and shadow as the snake). The light file gives the shapes and the light colours,
// icon.json the dark ones. Cropped with room for the shadow, which falls downwards.
const FIT = 860, PAD = { x: 40, top: 16, bottom: 72 };
const tight = fs.readFileSync(path.join(LOGO_DIR, 'serpiff-wordmark-light-tight.svg'), 'utf8');
const [, W, H] = tight.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/).map(Number);
const k = FIT / W, tx = (1024 - FIT) / 2, ty = (1024 - H * k) / 2;
const layerSvg = (inner) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024"><g transform="translate(${tx} ${+ty.toFixed(2)}) scale(${+k.toFixed(5)})">${inner}</g></svg>\n`;
const iconPart = (inner) => layerSvg(tight.match(/<svg [^>]*>(<g transform="[^"]*"><g transform="[^"]*">)/)[1] + inner + '</g></g>');
const [snakeL, addedL, removedL] = group.layers;
const wordmarkLayers = [
  { name: 'snake', svg: iconPart(tight.match(/<path fill-rule="evenodd"[^>]*\/>/)[0]), dark: darkOf(snakeL) },
  { name: 'added', svg: iconPart(tight.match(/<rect [^>]*fill="#1a7f37"\/>/)[0]), dark: darkOf(addedL) },
  { name: 'removed', svg: iconPart(tight.match(/<rect [^>]*fill="#cf222e"\/>/)[0]), dark: darkOf(removedL) },
  { name: 'text', svg: layerSvg([...tight.matchAll(/<path fill="[^"]*" d="[^"]*"\/>/g)].pop()[0]), dark: darkOf(snakeL) },
];
const x = Math.floor(tx - PAD.x), y = Math.floor(ty - PAD.top);
const w = Math.ceil(FIT + 2 * PAD.x), h = Math.ceil(H * k + PAD.top + PAD.bottom);
// where the artwork sits in the PNG, for the OGP card and the README's width
const wordmark = { file: path.join(LOGO_DIR, 'serpiff-wordmark-light-glass.png'), w, h, artX: tx - x, artY: ty - y, artW: FIT, artH: H * k };
for (const scheme of ['light', 'dark']) {
  const out = path.join(LOGO_DIR, `serpiff-wordmark-${scheme}-glass.png`);
  matte(`wordmark-${scheme}`, wordmarkLayers, scheme === 'dark', out, [x, y, w, h]);
  wrote(out);
}
console.log(`README width for a ${README_WIDTH}px wordmark: ${Math.round(README_WIDTH * wordmark.w / wordmark.artW)}`);

// 4. OGP image: white ground, the snake mark tiled faintly as in the site's background (scale 0.5, opacity 0.06,
// two to a 132px tile), and the light glass wordmark on a rounded card in the middle (artwork 760 wide, card
// margins 60 and 50).
{
  const mark = fs.readFileSync(path.join(LOGO_DIR, 'serpiff-icon-light.svg'), 'utf8').match(/<svg [^>]*>([\s\S]*)<\/svg>/)[1];
  const OW = 1200, OH = 630, s = 760 / wordmark.artW;
  const cardW = 760 + 120, cardH = wordmark.artH * s + 100, cardX = (OW - cardW) / 2, cardY = (OH - cardH) / 2;
  const n = (v) => +v.toFixed(2);
  const html = `<!doctype html><html><body style="margin:0"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${OW} ${OH}" width="${OW}" height="${OH}" style="display:block">`
    + `<defs><g id="mark" transform="scale(0.5)">${mark}</g>`
    + `<pattern id="tile" width="132" height="132" patternUnits="userSpaceOnUse"><use href="#mark"/><use href="#mark" x="66" y="66"/></pattern></defs>`
    + `<rect width="${OW}" height="${OH}" fill="#ffffff"/><rect width="${OW}" height="${OH}" fill="url(#tile)" opacity="0.06"/>`
    + `<rect x="${n(cardX)}" y="${n(cardY)}" width="${cardW}" height="${n(cardH)}" rx="28" fill="${BG}"/>`
    + `<image href="${path.basename(wordmark.file)}" x="${n(cardX + 60 - wordmark.artX * s)}" y="${n(cardY + 50 - wordmark.artY * s)}" width="${n(wordmark.w * s)}" height="${n(wordmark.h * s)}"/>`
    + `</svg></body></html>\n`;
  fs.copyFileSync(wordmark.file, path.join(tmp, path.basename(wordmark.file)));
  fs.writeFileSync(path.join(tmp, 'og.html'), html);
  const out = path.join(LOGO_DIR, 'serpiff-og.png');
  run(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-color-profile=srgb', `--window-size=${OW},${OH}`, `--screenshot=${out}`,
    'file://' + path.join(tmp, 'og.html')]);
  wrote(out);
}
