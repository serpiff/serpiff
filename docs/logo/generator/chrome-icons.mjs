// The Chrome extension's 128 and 48 px icons (integrations/chrome/icons/), in the Liquid Glass look of the app icon.
// macOS draws that look itself, so the picture comes from the installed app (app-icon.swift), not from icon.icon:
// the output follows the version of the app at SERPIFF_APP (default /Applications/serpiff.app). The 16 and 32 px
// toolbar icons stay flat (the glass rim and shadow blur the snake at 16px) and are not touched here.
//
// The macOS icon's body fills about 80% of its canvas, so at 128 the 1024 picture is drawn at 120px, 4px in
// (a body of about 96px in a 16px clear margin, as the Chrome Web Store asks), and at 48 at 45px, 1.5px in.
// Headless Chrome does the scaling. See README.md for the setup.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..', '..');
const OUT_DIR = path.join(root, 'integrations', 'chrome', 'icons');
const APP = process.env.SERPIFF_APP ?? '/Applications/serpiff.app';
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SIZES = [[128, 120, 4], [48, 45, 1.5]];   // [canvas, picture, offset]

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
let SWIFTC = '';
try { SWIFTC = run('xcrun', ['--find', 'swiftc']).trim(); } catch { /* reported below */ }
for (const [what, p] of [['serpiff.app (or set SERPIFF_APP)', APP], ['swiftc (Xcode)', SWIFTC], ['Google Chrome (or set CHROME)', CHROME]]) {
  if (!p || !fs.existsSync(p)) { console.error(`${what} not found: ${p}`); process.exit(1); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'serpiff-chrome-icons-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));   // also on a failure
const wrote = (file) => console.log('wrote', path.relative(process.cwd(), file));

const version = run('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', path.join(APP, 'Contents', 'Info.plist')]).trim();
console.log(`icon of ${APP} (${version})`);
const appIcon = path.join(tmp, 'app-icon');
run('xcrun', ['swiftc', '-O', '-o', appIcon, path.join(here, 'app-icon.swift')]);
run(appIcon, [APP, path.join(tmp, 'icon.png')]);

for (const [size, pic, at] of SIZES) {
  const html = path.join(tmp, `${size}.html`);
  fs.writeFileSync(html, `<!doctype html><html><head><meta charset="utf-8"><style>`
    + `html,body{margin:0;width:${size}px;height:${size}px;background:transparent;overflow:hidden}`
    + `img{position:absolute;left:${at}px;top:${at}px;width:${pic}px;height:${pic}px}`
    + `</style></head><body><img src="icon.png"></body></html>\n`);
  const out = path.join(OUT_DIR, `${size}.png`);
  run(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-color-profile=srgb', '--force-device-scale-factor=1',
    '--default-background-color=00000000', `--window-size=${size},${size}`, `--screenshot=${out}`, 'file://' + html]);
  wrote(out);
}
