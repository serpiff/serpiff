// The Dock icon of the dev app (`make app-dev`, Issue #1088): crates/app/icons/dev/icon.icns, the app icon with the
// snake and rows shrunk to 0.82x and a dark band with a white "DEV" under them. tauri-codegen embeds it in a dev
// build through `bundle.icon` of crates/app/tauri.dev.conf.json. Kept apart from glass.mjs so that running it
// rewrites nothing else. Same route as glass.mjs section 1: a copy of icon.icon with the extra layers, rendered
// by ictool, shrunk to 824 in 1024, and turned into an .icns by `tauri icon`. macOS only; see README.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..', '..');
const APP_ICONS = path.join(root, 'crates', 'app', 'icons');
const ICON = path.join(APP_ICONS, 'icon.icon');
const OUT = path.join(APP_ICONS, 'dev', 'icon.icns');
const ICTOOL = process.env.ICTOOL ?? '/Applications/Xcode.app/Contents/Applications/Icon Composer.app/Contents/Executables/ictool';
const TAURI = path.join(root, 'web', 'node_modules', '.bin', 'tauri');

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
let SWIFTC = '';
try { SWIFTC = run('xcrun', ['--find', 'swiftc']).trim(); } catch { /* reported below */ }
for (const [what, p] of [['ictool (Xcode, or set ICTOOL)', ICTOOL], ['swiftc (Xcode)', SWIFTC], ['tauri (npm ci in web/)', TAURI]]) {
  if (!p || !fs.existsSync(p)) { console.error(`${what} not found: ${p}`); process.exit(1); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'serpiff-dev-icon-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));   // also on a failure
const glass = path.join(tmp, 'glass');
run('xcrun', ['swiftc', '-O', '-o', glass, path.join(here, 'glass.swift')]);

// A copy of icon.icon: the snake and rows layers shrunk about (512, 60), plus a second group with the band and "DEV".
const dev = path.join(tmp, 'dev.icon');
fs.mkdirSync(path.join(dev, 'Assets'), { recursive: true });
const icon = JSON.parse(fs.readFileSync(path.join(ICON, 'icon.json'), 'utf8'));
const S = 0.82, CX = 512, TY = 60;
for (const l of icon.groups[0].layers) {
  const src = fs.readFileSync(path.join(ICON, 'Assets', l['image-name']), 'utf8');
  const svg = src.replace('<g transform="', `<g transform="translate(${CX} ${TY}) scale(${S}) translate(${-CX} ${-TY}) `);
  if (svg === src) { console.error(`${l['image-name']}: no <g transform="..."> to shrink`); process.exit(1); }
  fs.writeFileSync(path.join(dev, 'Assets', l['image-name']), svg);
}
const wrap = (inner) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">${inner}</svg>\n`;
fs.writeFileSync(path.join(dev, 'Assets', 'band.svg'), wrap('<rect x="0" y="770" width="1024" height="254" fill="#1f2328"/>'));
// D, E, V as paths (150 high, 410 wide together), so the look does not depend on a font
const D = 'M0 0H55A65 75 0 0 1 55 150H0Z M36 36V114H55A29 39 0 0 0 55 36Z';
const E = 'M0 0H100V36H36V57H90V93H36V114H100V150H0Z';
const V = 'M0 0H38L65 108L92 0H130L84 150H46Z';
const x0 = 512 - 410 / 2, y0 = 822;
const g = (d, dx) => `<path fill-rule="evenodd" fill="#ffffff" transform="translate(${x0 + dx} ${y0})" d="${d}"/>`;
fs.writeFileSync(path.join(dev, 'Assets', 'dev.svg'), wrap(g(D, 0) + g(E, 150) + g(V, 280)));
icon.groups.push({ layers: [{ 'image-name': 'dev.svg', name: 'dev' }, { 'image-name': 'band.svg', name: 'band' }] });
fs.writeFileSync(path.join(dev, 'icon.json'), JSON.stringify(icon, null, 2) + '\n');

// Same call as glass.mjs
const png = path.join(tmp, 'dev.png');
run(ICTOOL, [dev, '--export-image', '--output-file', png, '--platform', 'macOS', '--rendition', 'Default',
  '--width', '512', '--height', '512', '--scale', '2', '--design-generation', '27']);
if (process.env.DEV_ICON_PNG) fs.copyFileSync(png, process.env.DEV_ICON_PNG);   // for looking at the 1024 render
run(glass, ['place', png, path.join(tmp, 'grid.png'), '1024', '824']);
const out = path.join(tmp, 'tauri');
run(TAURI, ['icon', path.join(tmp, 'grid.png'), '-o', out]);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.copyFileSync(path.join(out, 'icon.icns'), OUT);
console.log('wrote', path.relative(process.cwd(), OUT));
