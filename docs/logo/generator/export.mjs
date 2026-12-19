// Turn logo-geometry.json into the logo files:
//   web/public/favicon.svg                 colours follow prefers-color-scheme, the eye is a real hole
//   docs/logo/serpiff-icon-{light,dark}.svg      fixed colours, transparent background
//   docs/logo/serpiff-badge-{light,dark}.svg     the icon on a rounded card
//   docs/logo/serpiff-wordmark-{light,dark}.svg  icon + "serpiff" on a card
//   docs/logo/serpiff-wordmark-{light,dark}-tight.svg   the same, transparent, cropped to the artwork
//   crates/app/icons/icon.icon/            the macOS 26 Liquid Glass app icon (Icon Composer format: icon.json + Assets/*.svg)
// The glass PNGs (the older app icon, the avatar, the README wordmark, the OGP image) are rendered from icon.icon
// and the tight wordmark by glass.mjs.
//
// The wordmark's letters are outlined from JetBrains Mono SemiBold with opentype.js, so the files
// do not depend on the font being installed. See README.md for the setup.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const opentype = require('opentype.js');

const G = JSON.parse(fs.readFileSync(path.join(here, 'logo-geometry.json'), 'utf8'));
const LOGO_DIR = path.join(here, '..');
const FAVICON = path.join(here, '..', '..', '..', 'web', 'public', 'favicon.svg');
const ICON_DIR = path.join(here, '..', '..', '..', 'crates', 'app', 'icons', 'icon.icon');
const FONT = process.env.JETBRAINS_MONO_SEMIBOLD ?? path.join(here, 'fonts', 'JetBrainsMono-SemiBold.ttf');

// centre the artwork in the 64 box
const dx = +(32 - (G.bbox.x + G.bbox.w / 2)).toFixed(2), dy = +(32 - (G.bbox.y + G.bbox.h / 2)).toFixed(2);
const eyeHole = `M${(G.eye.cx - G.eye.r).toFixed(2)} ${G.eye.cy.toFixed(2)} a${G.eye.r} ${G.eye.r} 0 1 0 ${(2 * G.eye.r).toFixed(2)} 0 a${G.eye.r} ${G.eye.r} 0 1 0 ${(-2 * G.eye.r).toFixed(2)} 0 Z`;
const snakePath = (fill) => `<path fill-rule="evenodd" fill="${fill}" d="${G.body} ${eyeHole}"/>`;
const linesSvg = (rem, add) => G.lines.map(l => `<rect x="${l.x}" y="${l.y}" width="${l.w}" height="${l.h}" rx="${l.h / 2}" fill="${l.kind === 'removed' ? rem : add}"/>`).join('');
const iconGroup = (ink, rem, add, tx = dx, ty = dy) => `<g transform="translate(${tx} ${ty})">${snakePath(ink)}${linesSvg(rem, add)}</g>`;
const C = {
  light: { ink: '#1f2328', rem: '#cf222e', add: '#1a7f37', bg: '#ededed' },
  dark:  { ink: '#e6edf3', rem: '#f85149', add: '#3fb950', bg: '#34383d' },
};
const head = `<?xml version="1.0" encoding="UTF-8"?>\n<!-- serpiff logo: a snake-shaped S staring at a diff. Text set in JetBrains Mono (SIL OFL 1.1), outlined. -->\n`;
const write = (file, svg) => { fs.writeFileSync(file, svg); console.log('wrote', path.relative(process.cwd(), file)); };

// 1. favicon: colours follow the colour scheme, eye is a real hole
write(FAVICON, head + `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
<style>.s{fill:${C.light.ink}}.r{fill:${C.light.rem}}.a{fill:${C.light.add}}@media (prefers-color-scheme: dark){.s{fill:${C.dark.ink}}.r{fill:${C.dark.rem}}.a{fill:${C.dark.add}}}</style>
<g transform="translate(${dx} ${dy})"><path class="s" fill-rule="evenodd" d="${G.body} ${eyeHole}"/>${G.lines.map(l => `<rect class="${l.kind === 'removed' ? 'r' : 'a'}" x="${l.x}" y="${l.y}" width="${l.w}" height="${l.h}" rx="${l.h / 2}"/>`).join('')}</g>
</svg>\n`);

// 2. icon and badge, fixed colours
for (const [name, c] of Object.entries(C)) {
  write(path.join(LOGO_DIR, `serpiff-icon-${name}.svg`), head + `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">${iconGroup(c.ink, c.rem, c.add)}</svg>\n`);
  write(path.join(LOGO_DIR, `serpiff-badge-${name}.svg`), head + `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80" width="80" height="80"><rect width="80" height="80" rx="18" fill="${c.bg}"/><g transform="translate(8 8)">${iconGroup(c.ink, c.rem, c.add)}</g></svg>\n`);
}

// 3. Liquid Glass app icon (macOS 26+): layers over a flat background, no rounded corners or card in the artwork
// (the system adds the corners, the margin and the glass). Layer SVGs are 1024x1024 with the artwork placed in
// the same proportion as the badge: a 64 box in an 80 frame with an 8 margin -> scale 12.8, margin 102.4.
{
  const k = 1024 / 80, margin = 8 * k;
  const layer = (inner) => `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024"><g transform="translate(${margin} ${margin}) scale(${k}) translate(${dx} ${dy})">${inner}</g></svg>\n`;
  const rows = (kind, fill) => G.lines.filter(l => l.kind === kind).map(l => `<rect x="${l.x}" y="${l.y}" width="${l.w}" height="${l.h}" rx="${l.h / 2}" fill="${fill}"/>`).join('');
  const srgb = (hex) => 'srgb:' + [1, 3, 5].map(i => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(5)).join(',') + ',1.00000';
  const solid = (hex) => ({ solid: srgb(hex) });
  const dark = (hex) => [{ appearance: 'dark', value: solid(hex) }];
  const icon = {
    fill: solid(C.light.bg),
    'fill-specializations': [{ value: solid(C.light.bg) }, { appearance: 'dark', value: solid(C.dark.bg) }],
    groups: [{
      layers: [
        { 'fill-specializations': dark(C.dark.ink), 'image-name': 'snake.svg', name: 'snake' },
        { 'fill-specializations': dark(C.dark.add), 'image-name': 'added.svg', name: 'added' },
        { 'fill-specializations': dark(C.dark.rem), 'image-name': 'removed.svg', name: 'removed' },
      ],
      shadow: { kind: 'neutral', opacity: 0.5 },
      translucency: { enabled: true, value: 0.5 },
    }],
    'supported-platforms': { squares: ['macOS'] },
  };
  fs.rmSync(path.join(ICON_DIR, 'Assets'), { recursive: true, force: true });   // no stale layers after a rename
  fs.mkdirSync(path.join(ICON_DIR, 'Assets'), { recursive: true });
  write(path.join(ICON_DIR, 'icon.json'), JSON.stringify(icon, null, 2) + '\n');
  write(path.join(ICON_DIR, 'Assets', 'snake.svg'), layer(snakePath(C.light.ink)));
  write(path.join(ICON_DIR, 'Assets', 'added.svg'), layer(rows('added', C.light.add)));
  write(path.join(ICON_DIR, 'Assets', 'removed.svg'), layer(rows('removed', C.light.rem)));
}

// 4. wordmark: icon + "serpiff" outlined from JetBrains Mono SemiBold
// Without the font the wordmarks (4 and 5) are skipped and the exit code is 1.
let wordmarkFailed = false;
wordmark: {
if (!fs.existsSync(FONT)) {
  console.error(`font not found: ${FONT}\nput JetBrainsMono-SemiBold.ttf there or set JETBRAINS_MONO_SEMIBOLD (see README.md)`);
  wordmarkFailed = true;
  break wordmark;
}
const font = opentype.parse(fs.readFileSync(FONT).buffer.slice(0));
const S = 64;                       // icon size in user units
const fs_ = S * 0.66;               // font size: 0.66 x icon
const tracking = -0.02 * fs_;       // letter-spacing -0.02em
const gap = S / 5, padY = S / 3, padX = S / 2;
let x = 0; const parts = []; const scale = fs_ / font.unitsPerEm;
for (const ch of 'serpiff') {
  const g = font.charToGlyph(ch);
  parts.push({ glyph: g, x });
  x += g.advanceWidth * scale + tracking;
}
const textW = x - tracking;
// vertical centre: the x-height box centred on the icon's centre (keeps the visual weight of the word on the
// snake's middle; the p descender and the f ascenders stick out of it, the card and the tight crop leave room)
const xHeight = (font.tables.os2?.sxHeight ?? 0.55 * font.unitsPerEm) * scale;
const baseline = padY + S / 2 + xHeight / 2;
let textPath = '';
for (const p of parts) textPath += p.glyph.getPath(padX + S + gap + p.x, baseline, fs_).toPathData(2) + ' ';
const W = +(padX + S + gap + textW + padX).toFixed(2), Hh = S + 2 * padY;
for (const [name, c] of Object.entries(C)) {
  const inner = `<g transform="translate(${padX} ${padY})">${iconGroup(c.ink, c.rem, c.add)}</g><path fill="${c.ink}" d="${textPath.trim()}"/>`;
  write(path.join(LOGO_DIR, `serpiff-wordmark-${name}.svg`), head + `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${Hh}" width="${W}" height="${Hh}"><rect width="${W}" height="${Hh}" rx="14" fill="${c.bg}"/>${inner}</svg>\n`);
}

// 5. tight wordmark: transparent, no card, the viewBox hugs the artwork. The height is the union of the
// icon and the letters: "serpiff" has a descender (p) and ascenders (f), so the icon is not always the
// tallest element; the letters stay placed by their x-height box (see above), only the crop grows.
{
  const padT = 1.5;                                 // a hair of room so round caps are not clipped
  const iconLeft = G.bbox.x + dx, iconRight = G.bbox.x + G.bbox.w + dx;
  const textX0 = iconRight - iconLeft + gap;        // the icon's left edge sits at 0
  const baseline0 = baseline - padY;                // the baseline in the icon's own 64 box
  // the letters' real vertical extent at that baseline (opentype's path bounding box)
  let textTop = Infinity, textBottom = -Infinity;
  for (const p of parts) {
    const bb = p.glyph.getPath(textX0 + p.x, baseline0, fs_).getBoundingBox();
    textTop = Math.min(textTop, bb.y1); textBottom = Math.max(textBottom, bb.y2);
  }
  const top = Math.min(G.bbox.y + dy, textTop), bottom = Math.max(G.bbox.y + G.bbox.h + dy, textBottom);
  const Ht = +(bottom - top + 2 * padT).toFixed(2);
  const shiftY = -(top - padT);                     // move the topmost edge to padT
  let textT = '';
  for (const p of parts) textT += p.glyph.getPath(textX0 + p.x, baseline0 + shiftY, fs_).toPathData(2) + ' ';
  const Wt = +(textX0 + textW).toFixed(2);
  for (const [name, c] of Object.entries(C)) {
    const inner = `<g transform="translate(${(-iconLeft).toFixed(2)} ${shiftY.toFixed(2)})">${iconGroup(c.ink, c.rem, c.add)}</g><path fill="${c.ink}" d="${textT.trim()}"/>`;
    write(path.join(LOGO_DIR, `serpiff-wordmark-${name}-tight.svg`), head + `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${Wt} ${Ht}" width="${Wt}" height="${Ht}">${inner}</svg>\n`);
  }
}
}

if (wordmarkFailed) process.exit(1);
