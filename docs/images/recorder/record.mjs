// Records the four README demo animations (docs/images/{viewed,peek,
// markdown,since-viewed}-{light,dark}.gif) plus five stills (docs/images/
// {indent,storybook,questions,suggestions,develop}-{light,dark}.png) against a
// live serpiff server, in both light and dark.
// Rerun with:
//   node record.mjs [a|b|c|d|e|f|g|h|i|all] [light|dark|both] [--examples-dir=<path>]
//
// Prerequisites (see docs/images/recorder/README.md for the full story):
//   - Node.js 18+
//   - a release build of this repo (`cd web && npm ci && npm run build`,
//     then `cargo build --release` from the repo root)
//   - a local clone of noi/serpiff-examples whose `origin` is on
//     github.com, with PR #10 (head `readme-demo`, base `readme-demo-base`)
//     still open, including its `ui/Card.tsx` change (scene D), AND PR #24
//     (head `demo/storybook`, base `demo/storybook-base`) still open, with
//     its `storybook/` Vite + React + Storybook fixture (scene E), AND three
//     LOCAL branches (not just fetched — plain `git clone` of a local path
//     only carries over `refs/heads/*`, see `cloneExamplesForSceneF`)
//     demo/since-viewed-base / demo/since-viewed-1 / demo/since-viewed, no
//     PR needed (scene F)
//   - Go + `gopls` on PATH (scene B opens peeks through serpiff's built-in
//     LSP integration, which shells out to gopls)
//   - `gh auth login` (scene C uses serpiff's own API for both listing PR
//     #10's comment threads and cleaning up after itself, and that API
//     shells out to `gh` for both)
//   - npm on PATH, and enough time/bandwidth for `npm ci` (scene E builds
//     PR #24's Storybook fixture, base and head, through serpiff's own
//     Storybook integration — docs/design.md §21. Each build runs its own
//     `npm ci` in a fresh, throwaway worktree that's removed once that build
//     finishes — one scene E take runs it twice (base, head), `both` runs it
//     four times — so it's never skipped, only npm's own package cache
//     (`~/.npm`) is shared and reused across runs)
//   - scenes G and H only: the `claude` CLI on PATH and logged in (they run
//     a real Question / Suggestions run, docs/design.md §41 / §24 — about
//     $0.05 (G) and $0.07 (H) per run, with Sonnet); neither writes to GitHub
//   - scene I only: the same `claude` (one real Claude chat in a Develop
//     worktree, docs/design.md §59 / §65 — about $0.08 per run, with Sonnet),
//     and a local `main` branch in EXAMPLES_DIR; it writes nothing to GitHub
//   - `npx playwright install chromium`
//
// Scenes A/B/C/F capture raw lossless PNG frames via CDP `Page.startScreencast`
// instead of Playwright's `recordVideo` (VP8 WebM — lossy, 4:2:0 chroma —
// washes out colors and softens glyphs before encoding even starts). Frames
// go straight into ffmpeg's concat demuxer with each frame's REAL duration
// (deduped: identical consecutive frames are dropped and their time folded
// into the previous kept frame), so the GIF is built directly from lossless
// stills with correct variable timing — no lossy intermediate video at all.
// Scenes D, E, G, H and I are single stills, not animations, so they skip that
// whole pipeline and write a lossless PNG directly via Playwright's own
// `page.screenshot`. G and H take both themes from ONE answer of the real
// `claude` (one server, one session; `emulateMedia` swaps the theme).
// Each scene determines its fixed crop geometry BEFORE the on-camera part
// starts and never scrolls the PAGE again once it does (scene E's own
// Storybook dock never scrolls internally either — see `sceneE`'s own doc
// for how it keeps only two of Button.stories.tsx's five stories in frame).
// Scene F never even opens a page until every Viewed/refresh step is done —
// see `sceneF`'s own doc.
//
// Env:
//   SERPIFF_BIN  path to the serpiffd binary, default this repo's own
//                 release build (../../../target/release/serpiffd[.exe],
//                 resolved relative to this script)
//   EXAMPLES_DIR  required (no default): a local clone of
//                 noi/serpiff-examples whose `origin` is on github.com.
//                 May also be passed as --examples-dir=<path>
//   OUT_DIR       output dir, default docs/images/ (this script's parent
//                 dir) — the final GIF names are what README.md embeds
//   FFMPEG        path to ffmpeg binary, default node_modules/ffmpeg-static
//   PORT          server port, default 3951 (never 3939 — that's the dev
//                 server's port and may be in use)
//
// Intermediate PNG frames and the per-scene SERPIFF_HOME live under an OS
// temp dir for the run and are deleted when the script exits, including on
// Ctrl+C (SIGINT) — which also deletes scene C's pending PR comment if one
// is still outstanding at that point and stops the running serpiff server.

import { chromium } from 'playwright';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import ffmpegPathDefault from 'ffmpeg-static';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

const PORT = process.env.PORT || '3951';
const BASE_URL = `http://127.0.0.1:${PORT}`;
const DEFAULT_SERPIFF_BIN = path.join(REPO_ROOT, 'target', 'release', process.platform === 'win32' ? 'serpiffd.exe' : 'serpiffd');
const SERPIFF_BIN = process.env.SERPIFF_BIN || DEFAULT_SERPIFF_BIN;
const OUT_DIR = process.env.OUT_DIR || path.join(__dirname, '..');
const FFMPEG = process.env.FFMPEG || ffmpegPathDefault;

if (!fs.existsSync(SERPIFF_BIN)) {
  console.error(
    `SERPIFF_BIN not found at ${SERPIFF_BIN}.\n` +
      'Build a release binary first (from the repo root):\n' +
      '  cd web && npm ci && npm run build && cd ..\n' +
      '  cargo build --release\n' +
      'or point SERPIFF_BIN at an existing binary.',
  );
  process.exit(1);
}

/** EXAMPLES_DIR has no default on purpose: it must be someone's real local
 * clone of noi/serpiff-examples (with PR #10 open on it), never something
 * this script invents or reuses across machines. Accepts the env var or
 * --examples-dir=<path>; fails loudly with next steps rather than silently
 * falling back to a guess. The origin check is pinned to that exact repo
 * (not just "any …/serpiff-examples") since PR #10's number and branch
 * names are specific to it. */
function resolveExamplesDir() {
  const flag = process.argv.find((a) => a.startsWith('--examples-dir='));
  const dir = flag ? flag.slice('--examples-dir='.length) : process.env.EXAMPLES_DIR;
  if (!dir) {
    console.error(
      'EXAMPLES_DIR is required: set the EXAMPLES_DIR env var or pass --examples-dir=<path>,\n' +
        'pointing at a local clone of noi/serpiff-examples (PR #10, head "readme-demo",\n' +
        'must still be open).',
    );
    process.exit(1);
  }
  const resolved = path.resolve(dir);
  if (!fs.existsSync(resolved)) {
    console.error(`EXAMPLES_DIR does not exist: ${resolved}`);
    process.exit(1);
  }
  let origin;
  try {
    origin = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: resolved, encoding: 'utf8' }).trim();
  } catch (e) {
    console.error(`EXAMPLES_DIR (${resolved}) is not a git repo with an "origin" remote: ${e.message}`);
    process.exit(1);
  }
  if (!/github\.com[:/]noi\/serpiff-examples(\.git)?$/i.test(origin)) {
    console.error(`EXAMPLES_DIR (${resolved})'s origin must be github.com/noi/serpiff-examples, got: ${origin}`);
    process.exit(1);
  }
  return resolved;
}
const EXAMPLES_DIR = resolveExamplesDir();

// Real (not symlinked) path: on macOS os.tmpdir() lives under /var, which is
// itself a symlink to /private/var, and comparing/removing paths gets
// confusing (and occasionally wrong) if some tools see the symlinked form
// and others see the resolved one.
const RUN_TMP_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'serpiff-recorder-')));
const FRAMES_DIR = path.join(RUN_TMP_ROOT, 'frames');
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(FRAMES_DIR, { recursive: true });

function rmSyncReported(p, label) {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch (e) {
    console.error(`[cleanup] failed to remove ${label} at ${p}: ${e.message} — remove it by hand`);
  }
}

// Height is generous headroom, not a target — every scene measures its own
// real max content height and crops to that.
//
// Since the rails (docs/design.md §47, §68) the window also holds a 40px left
// rail and a 40px right rail around the diff pane, and the pane — not the
// window — is what has to be wide enough that the diff doesn't wrap. The
// gutters grew too (the +/- column, the decl range bar), so 1080px (measured
// 2026-12-04; was 1010px) is the narrowest round width at which these files'
// lines still sit on one row. The viewport is 80px wider than that, and every
// shot/crop takes just the pane's own `CONTENT_W` from `CONTENT_X`, leaving
// the rails out.
// (`b` closes the sidebar panel and the right panel starts closed; only the
// two 40px rails are left.)
const RAIL_PX = 40;
const CONTENT_X = RAIL_PX;
const CONTENT_W = 1080;
const VIEWPORT = { width: CONTENT_W + RAIL_PX * 2, height: 1300 };
// PR #10 (head `readme-demo`, base `readme-demo-base`) — scenes A–D's own PR,
// and `registerAndCreateSession`/`runScene`'s shared default (scene E passes
// `SCENE_E_PR` instead; see that constant's own doc below).
const DEFAULT_PR = 10;
const SESSION_LABEL = 'Title-case names and add Farewell';
const ALL_FILES = ['docs/usage.md', 'internal/greet/greet.go', 'internal/greet/options.go', 'internal/greet/words.go', 'main.go', 'ui/Card.tsx'];
const MARGIN_BOTTOM_PX = 24;
// How long each GIF sits still on its last frame before looping — as encoded,
// too: `encodeFromConcat` hands the last frame's duration to the GIF muxer as
// `-final_delay`, so this is exactly the GIF's last delay.
const END_HOLD_MS = 1500;
// Scene F loops from its end hold straight into its start hold, so together
// they're how long from viewed sits still — sized to match the from-base hold
// (~1.8s as encoded) so both states read at the same pace.
const SCENE_F_START_HOLD_MS = 400;
const SCENE_F_END_HOLD_MS = 1400;

// Scene E (docs/design.md §21 "Storybook") is a SECOND, unrelated PR on the
// same EXAMPLES_DIR clone — noi/serpiff-examples PR #24 (head
// `demo/storybook`, base `demo/storybook-base`), not PR #10. `registerAndCreateSession`/
// `openSession`/`isolateFile` all take the PR number, session label and file
// list as parameters (scenes A–D keep passing the PR #10 values above via
// their own defaults) rather than switching on a scene id, so a future scene
// on a third PR is just another set of arguments, not a new branch. No
// explicit `base_ref` is sent to `POST /api/sessions` either way: the server
// resolves it itself from the PR's own base branch on GitHub
// (`routes::sessions::create`, `resolve_pr_base_ref`) when none is given,
// which is exactly PR #24's real base (`demo/storybook-base`) — the same
// thing scenes A–D have always relied on for PR #10.
const SCENE_E_PR = 24;
const SCENE_E_SESSION_LABEL = '#24';
const SCENE_E_TARGET = 'storybook/src/components/Button.stories.tsx';
// The full set of PR #24's changed files (`gh pr view 24 -R noi/serpiff-examples
// --json files`), used the same way `ALL_FILES` is for PR #10: `isolateFile`
// hides every OTHER entry in this list so only `SCENE_E_TARGET`'s own
// section is visible.
const SCENE_E_FILES = [
  'storybook/src/components/Button.stories.tsx',
  'storybook/src/components/Button.tsx',
  'storybook/src/components/Card.stories.tsx',
  'storybook/src/components/Card.tsx',
  'storybook/src/components/Counter.stories.tsx',
  'storybook/src/components/Legacy.stories.tsx',
  'storybook/src/components/Legacy.tsx',
  'storybook/src/components/Links.stories.tsx',
  'storybook/src/components/Tag.stories.tsx',
  'storybook/src/misc/Hidden.stories.tsx',
];
// Only Primary (`args` changed) and Secondary are left in the shot — see
// `isolateStorybookPanelStories`'s and `sceneE`'s own doc for how and why.
const SCENE_E_VISIBLE_STORIES = 2;
// `StorybookDock.tsx`'s own `KEYBOARD_STEP` — how far ArrowUp/ArrowDown
// moves its resizer per keypress (`StoryFrame.tsx`'s own resizer uses the
// same 16px step, just hardcoded inline there rather than as a constant).
const RESIZER_KEYBOARD_STEP_PX = 16;
// `web/src/lib/storybookPanelHeight.ts`'s own `MIN_STORYBOOK_PANEL_HEIGHT`/
// `MAX_STORYBOOK_PANEL_HEIGHT` — mirrored here only as a safety clamp on the
// height `sceneE` computes and asks for (never as a target itself).
const STORYBOOK_PANEL_MIN_PX = 160;
const STORYBOOK_PANEL_MAX_PX = 800;

// Scene F (docs/design.md §6 "前回 Viewed 時点との差分", Issue #113) is neither
// PR — it's a THIRD, unrelated thing on the same EXAMPLES_DIR clone: three
// branches on noi/serpiff-examples with no PR at all, reviewed as a
// `local_branch` session instead. Load reads and parses a config file:
//   demo/since-viewed-base  main + internal/config/load.go (Config.Load)
//   demo/since-viewed-1     push 1 — Load gains a log.Printf and a
//                           `normalize(data)` call; `normalize` (new) and
//                           `parse` (rewritten) also change. Every changed
//                           unit (header, func:Load, func:normalize,
//                           func:parse) is marked Viewed AT THIS STATE,
//                           before push 2 ever happens
//   demo/since-viewed       push 2 — drops the log line, wraps the read
//                           error in `fmt.Errorf`, swaps the `log` import
//                           for `fmt`. Only Load and the import header
//                           actually differ from push 1 to push 2, so only
//                           those two come back `!`/since-viewed once the
//                           session catches up to push 2 — normalize and
//                           parse stay viewed (and folded)
// `SessionKind::LocalBranch` always re-resolves its branch by NAME
// (`crates/core/src/git.rs`'s `branch_sha`, `refs/heads/<name>` in the
// registered repo), so moving `SCENE_F_LOCAL_BRANCH`'s own ref from push 1
// to push 2 and calling refresh is indistinguishable, from the session's
// side, from a real push landing after Viewed was set — there is no need
// to ever create a PR, or to touch EXAMPLES_DIR itself, to demonstrate it.
const SCENE_F_BASE_BRANCH = 'demo/since-viewed-base';
const SCENE_F_PUSH1_BRANCH = 'demo/since-viewed-1';
const SCENE_F_PUSH2_BRANCH = 'demo/since-viewed';
// The name of the local branch this scene creates and moves itself, inside
// its own throwaway clone (`cloneExamplesForSceneF`) — never a branch name
// that exists on GitHub, so it can't be confused with one.
const SCENE_F_LOCAL_BRANCH = 'demo/since-viewed-local';
// A SECOND local branch, pointed at push 0 (`SCENE_F_BASE_BRANCH`) and
// never moved — passed as the session's own `base_ref`. Deliberately NOT
// `origin/${SCENE_F_BASE_BRANCH}`: `best_effort_fetch_base`
// (`crates/core/src/session.rs`) fetches from `origin` for any `base_ref`
// that starts with `origin/`, and by the time `create_session` runs, this
// scene's own throwaway clone's `origin` has already been repointed at the
// real github.com remote (`cloneExamplesForSceneF`) — an `origin/`-prefixed
// `base_ref` would make session creation reach out to GitHub for real. A
// plain local branch name never matches that prefix, so the fetch is
// skipped entirely; `merge_base`/`outline_pair` resolve it the same way
// either way (plain `refs/heads/<name>` lookup).
const SCENE_F_BASE_LOCAL_BRANCH = 'demo/since-viewed-base-local';
const SCENE_F_TARGET = 'internal/config/load.go';
// Every changed declaration unit in `SCENE_F_TARGET` as of push 1
// (`serpiff_lang::go`'s own key convention, docs/design.md §4) — marked
// Viewed, in this order, before the branch is moved to push 2.
const SCENE_F_DECLS = ['header', 'func:Load', 'func:normalize', 'func:parse'];

// -------------------------------------------------------- signal handling -

// Tracked so a SIGINT (Ctrl+C) mid-take can still clean up: the currently
// running serpiff server process, its SERPIFF_HOME, and — only while
// scene C has created a real pending PR comment it hasn't deleted yet —
// enough to delete it directly.
let activeServerProc = null;
let activeHome = null;
// Set only while scene F's own throwaway EXAMPLES_DIR clone
// (`cloneExamplesForSceneF`) exists — a SIGINT needs to prune/remove THIS
// directory's own worktree registrations, not EXAMPLES_DIR's (see
// `handleSignal`), since scene F's managed worktree lives under a
// different repo than every other scene's.
let activeSceneFRepoDir = null;
// Scene I's own throwaway clone (`cloneExamplesForSceneI`), for the same reason.
let activeSceneIRepoDir = null;
// The running server's startup token (`startServer`), or null.
let activeToken = null;
let pendingCleanupComment = null; // { sessionId, threadId, commentId } | null

/** `fetch` with the running server's startup token, when it has one (`startServer`). */
function api(url, init = {}) {
  if (!activeToken) return fetch(url, init);
  return fetch(url, { ...init, headers: { ...(init.headers ?? {}), 'X-Serpiff-Token': activeToken } });
}
let shuttingDown = false;

async function handleSignal(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.error(`\n[${signal}] caught — cleaning up before exit...`);
  if (pendingCleanupComment) {
    const { sessionId, threadId, commentId } = pendingCleanupComment;
    try {
      const res = await fetch(`${BASE_URL}/api/sessions/${sessionId}/threads/${threadId}/comments/${commentId}`, { method: 'DELETE' });
      console.error(`[${signal}] deleted pending PR #10 comment, status ${res.status}`);
    } catch (e) {
      console.error(`[${signal}] failed to delete pending PR #10 comment: ${e.message} — check manually (gh pr view 10 -R noi/serpiff-examples)`);
    }
  }
  if (activeServerProc) {
    const proc = activeServerProc;
    try { proc.kill(process.platform === 'win32' ? undefined : 'SIGINT'); } catch {}
    // Waited for (up to 8s), so its shutdown stops the chat's `claude` (scene I: that one runs in a
    // process group of its own, which the terminal's Ctrl+C does not reach) before the home goes.
    if (proc.exitCode === null && proc.signalCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 8000);
        proc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
  }
  if (activeHome) rmSyncReported(activeHome, 'scene home');
  // Same reasoning as `teardownHome`'s own second `git worktree prune`
  // (review "s1") — a build's own temporary worktree directory just got
  // deleted above; prune EXAMPLES_DIR's now-orphaned registration for it,
  // if any (a no-op when there isn't one, e.g. every scene but E).
  try {
    execFileSync('git', ['worktree', 'prune'], { cwd: EXAMPLES_DIR, stdio: 'ignore' });
  } catch {}
  // Scene F's own throwaway clone (if this SIGINT landed mid-scene-F) has
  // its OWN worktree registrations, separate from EXAMPLES_DIR's — same
  // "prune, then remove" order as `teardownHome`.
  if (activeSceneFRepoDir) {
    try {
      execFileSync('git', ['worktree', 'prune'], { cwd: activeSceneFRepoDir, stdio: 'ignore' });
    } catch {}
    rmSyncReported(activeSceneFRepoDir, 'scene f examples clone');
  }
  if (activeSceneIRepoDir) rmSyncReported(path.dirname(activeSceneIRepoDir), 'scene i examples clone');
  rmSyncReported(RUN_TMP_ROOT, 'temp root');
  process.exit(130);
}
process.on('SIGINT', () => { handleSignal('SIGINT').catch(() => process.exit(130)); });

// ---------------------------------------------------------------- server -

/** `extraConfig` is appended to `config.toml` verbatim — scene F uses it for
 * `poll_interval_secs` (see its own call site's doc), scene I for
 * `develop_worktree_root` (a function of the new home, since that path is
 * inside it); every other scene leaves it out and keeps the plain
 * `github_viewed_sync = false` config. */
function freshHome(key, extraConfig = '') {
  const home = path.join(RUN_TMP_ROOT, `home-${key}`);
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  const extra = typeof extraConfig === 'function' ? extraConfig(home) : extraConfig;
  fs.writeFileSync(path.join(home, 'config', 'config.toml'), `github_viewed_sync = false\n${extra}`);
  return home;
}

function ensurePortFree(port) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', (err) => {
      if (err.code === 'EADDRINUSE') reject(new Error(`Port ${port} is already in use — set PORT to a free one (never 3939, the dev server's own port).`));
      else reject(err);
    });
    probe.once('listening', () => probe.close(() => resolve()));
    probe.listen(port, '127.0.0.1');
  });
}

async function waitForServer(proc, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (proc.exitCode !== null) throw new Error(`serpiff server process exited early (code ${proc.exitCode}) before it came up`);
    try {
      const r = await api(BASE_URL + '/api/consent');
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('serpiff server did not come up in time');
}

/** Every `/api/*` but `/api/consent` answers 403 `consent_required` until the
 * EULA and the privacy policy are agreed to (docs/design.md §22), and the
 * scene's `SERPIFF_HOME` is brand new each time, so nothing is agreed to yet.
 * Posts the versions `GET /api/consent` itself reports — only into this
 * throwaway home's own DB, never the real one. */
async function acceptConsent() {
  const status = await api(BASE_URL + '/api/consent').then((r) => r.json());
  if (!status.required) return;
  const res = await api(BASE_URL + '/api/consent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ eula_version: status.eula_version, privacy_version: status.privacy_version }),
  });
  if (!res.ok) throw new Error('POST consent failed: ' + (await res.text()));
  // The first-run guide (§22 「初回起動の案内」) covers the whole page until it is
  // completed; `ui_language` is pinned to English because `auto` follows the
  // OS language (§44) and the README images are English.
  const onboarding = await api(BASE_URL + '/api/onboarding', { method: 'POST' });
  if (!onboarding.ok) throw new Error('POST onboarding failed: ' + (await onboarding.text()));
  const settings = await api(BASE_URL + '/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ui_language: 'en' }) });
  if (!settings.ok) throw new Error('PUT settings failed: ' + (await settings.text()));
}

/** `token`: start with `serve --token` (docs/design.md §17 「起動トークン」), which the Claude
 * chat needs (scene I). Every `/api/*` request then needs it, so `api` adds it while the server
 * runs; the other scenes start without one, and `api` is a plain `fetch` for them. */
async function startServer(home, { token = null } = {}) {
  await ensurePortFree(Number(PORT));
  const args = ['serve', '--port', PORT, ...(token ? ['--token', token] : [])];
  // `detached`: a process group of its own, so the terminal's Ctrl+C reaches only this script, and the
  // server gets the one SIGINT `handleSignal` sends. A second SIGINT makes serpiffd exit at once
  // (`register_exit_on_second_ctrl_c`), skipping the shutdown that stops the chat's `claude` (scene I).
  const proc = spawn(SERPIFF_BIN, args, { env: { ...process.env, SERPIFF_HOME: home }, stdio: 'ignore', detached: process.platform !== 'win32' });
  activeServerProc = proc;
  activeToken = token;
  try {
    await waitForServer(proc);
    await acceptConsent();
  } catch (e) {
    try { proc.kill(); } catch {}
    activeServerProc = null;
    activeToken = null;
    rmSyncReported(home, 'scene home (after failed server start)');
    throw e;
  }
  return proc;
}

async function stopServer(proc) {
  if (!proc) return;
  // SIGINT (rather than the default SIGTERM-equivalent kill()) gives the
  // server a chance to shut down gopls gracefully; Windows has no real
  // POSIX signals, so kill() there just terminates the process outright.
  try { proc.kill(process.platform === 'win32' ? undefined : 'SIGINT'); } catch {}
  const t0 = Date.now();
  while (Date.now() - t0 < 5000) {
    try {
      await fetch(BASE_URL + '/api/repos', { signal: AbortSignal.timeout(300) });
    } catch {
      activeServerProc = null;
      activeToken = null;
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  try { proc.kill(); } catch {} // still up after 5s of graceful shutdown — force it
  activeServerProc = null;
  activeToken = null;
}

async function registerAndCreateSession(prNumber = DEFAULT_PR) {
  const repoRes = await fetch(BASE_URL + '/api/repos', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: EXAMPLES_DIR }) });
  const repo = await repoRes.json();
  if (!repoRes.ok) throw new Error('register repo failed: ' + JSON.stringify(repo));
  const sessRes = await fetch(BASE_URL + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repo_id: repo.id, kind: { type: 'pull_request', number: prNumber } }) });
  const session = await sessRes.json();
  if (!sessRes.ok) throw new Error('create session failed: ' + JSON.stringify(session));
  return session;
}

/** `repoDir` defaults to EXAMPLES_DIR (every scene but F reviews something
 * on it directly); scene F passes its own throwaway clone instead, since
 * ITS managed worktree's `git worktree` registration lives in that clone's
 * `.git/worktrees/`, not EXAMPLES_DIR's — the worktree PATH under `home`
 * still comes out `serpiff-examples` either way (`repo.name`, parsed from
 * `origin`'s owner/name — see `cloneExamplesForSceneF` — is the same GitHub
 * repo in both cases, regardless of which local clone registered it). */
function teardownHome(home, repoDir = EXAMPLES_DIR) {
  try {
    execFileSync('git', ['worktree', 'remove', '--force', path.join(home, 'data', 'worktrees', 'serpiff-examples', '1')], { cwd: repoDir, stdio: 'ignore' });
  } catch {}
  try {
    execFileSync('git', ['worktree', 'prune'], { cwd: repoDir, stdio: 'ignore' });
  } catch {}
  rmSyncReported(home, 'scene home');
  // Review "s1": scene E's Storybook builds (docs/design.md §21) each make
  // their own short-lived DETACHED worktree under `home`'s own
  // storybook_root/tmp — normally self-removed (`WorktreeCleanupGuard`) the
  // instant a build finishes, but if the server was killed mid-build that
  // worktree's own directory can still exist when `home` is deleted just
  // above, leaving its `.git/worktrees/<id>` registration in `repoDir`
  // orphaned. The `prune` above runs BEFORE `home`'s directories are gone,
  // so it can only catch registrations that were ALREADY missing their
  // directory — this second prune, taken right after `rmSyncReported`,
  // catches the rest.
  try {
    execFileSync('git', ['worktree', 'prune'], { cwd: repoDir, stdio: 'ignore' });
  } catch {}
}

// ---------------------------------------------------------------- cursor --

function cursorInitScript(chipLabel) {
  if (document.getElementById('__demo_cursor')) return;
  // Hide the scrollbar entirely (visually only — scrolling still works,
  // we just never trigger it ourselves during a take). A visible
  // scrollbar thumb/track sitting right at the crop's right edge once
  // caught a probe pixel by coincidence, and it looks unpolished in a
  // recording either way.
  const noScrollbar = document.createElement('style');
  noScrollbar.textContent = `
    * { scrollbar-width: none !important; -ms-overflow-style: none !important; }
    *::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }
  `;
  document.head.appendChild(noScrollbar);
  const wrap = document.createElement('div');
  wrap.id = '__demo_cursor';
  Object.assign(wrap.style, { position: 'fixed', left: '0', top: '0', width: '18px', height: '22px', pointerEvents: 'none', zIndex: 2147483647, transform: 'translate(-100px,-100px)' });
  wrap.innerHTML = `
    <svg viewBox="0 0 18 22" width="18" height="22" style="filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))">
      <path d="M1 1v17l4.5-4 3 6.5 3-1.4-3-6.3H14Z" fill="#fff" stroke="#1f2328" stroke-width="1.3" stroke-linejoin="round"/>
    </svg>
    <span id="__demo_ctrl" style="position:absolute;left:18px;top:16px;font:600 10px/1 -apple-system,'Segoe UI',sans-serif;background:#1f2328;color:#fff;padding:3px 5px;border-radius:4px;opacity:0;transition:opacity .15s;white-space:nowrap;">${chipLabel}</span>
  `;
  document.body.appendChild(wrap);
}
async function setupCursor(page) { await page.evaluate(cursorInitScript, PEEK_KEY === 'Meta' ? '\u2318' : 'Ctrl'); }
async function setCursorPos(page, x, y) {
  await page.evaluate(({ x, y }) => { const el = document.getElementById('__demo_cursor'); if (el) el.style.transform = `translate(${x}px, ${y}px)`; }, { x, y });
}
async function setCtrlChip(page, on) {
  await page.evaluate((on) => { const el = document.getElementById('__demo_ctrl'); if (el) el.style.opacity = on ? '1' : '0'; }, on);
}

let lastPos = { x: VIEWPORT.width - 60, y: VIEWPORT.height - 50 };
async function moveTo(page, x, y, { steps = 14, frameMs = 20 } = {}) {
  const { x: x0, y: y0 } = lastPos;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    const x1 = x0 + (x - x0) * e;
    const y1 = y0 + (y - y0) * e;
    await page.mouse.move(x1, y1);
    await setCursorPos(page, x1, y1);
    await page.waitForTimeout(frameMs);
  }
  lastPos = { x, y };
}
// The app's own gesture key (docs/design.md §10 "Ctrl / Cmd + クリック"): on macOS only
// Cmd opens a peek (Ctrl+click is the context menu there), elsewhere Ctrl.
const PEEK_KEY = process.platform === 'darwin' ? 'Meta' : 'Control';
async function clickAt(page, x, y, { ctrl = false } = {}) {
  if (ctrl) { await page.keyboard.down(PEEK_KEY); await setCtrlChip(page, true); await page.waitForTimeout(250); }
  await page.mouse.click(x, y, { delay: 60 });
  await page.waitForTimeout(200);
  if (ctrl) { await page.waitForTimeout(150); await page.keyboard.up(PEEK_KEY); await setCtrlChip(page, false); }
}
// ------------------------------------------------------------- locating --

function declId(filePath, key) { return `decl-${encodeURIComponent(filePath)}-${encodeURIComponent(key)}`; }

/** Every "find a click target" helper tags the element (or, for a text
 * range, its containing cell) with this attribute instead of returning a
 * Playwright Locator/ElementHandle — `verifiedClick` re-finds it by the tag
 * right before clicking and cross-checks it against `document
 * .elementFromPoint(x,y)`, so the click provably lands exactly where the
 * drawn cursor is, and never through Playwright's own Locator.click()
 * (which does its own actionability checks and can auto-scroll, which this
 * script never wants). None of this ever scrolls the page. */
const CLICK_TAG = 'data-democlick';

async function findBySelector(page, selector, scopeSelector = 'body') {
  return page.evaluate(({ selector, scopeSelector, TAG }) => {
    document.querySelectorAll(`[${TAG}]`).forEach((e) => e.removeAttribute(TAG));
    const root = document.querySelector(scopeSelector) || document.body;
    const el = root.querySelector(selector);
    if (!el) return null;
    el.setAttribute(TAG, '1');
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  }, { selector, scopeSelector, TAG: CLICK_TAG });
}

async function findByExactText(page, tagName, exactText, scopeSelector = 'body') {
  return page.evaluate(({ tagName, exactText, scopeSelector, TAG }) => {
    document.querySelectorAll(`[${TAG}]`).forEach((e) => e.removeAttribute(TAG));
    const root = document.querySelector(scopeSelector) || document.body;
    const el = Array.from(root.querySelectorAll(tagName)).find((e) => (e.textContent || '').trim() === exactText);
    if (!el) return null;
    el.setAttribute(TAG, '1');
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  }, { tagName, exactText, scopeSelector, TAG: CLICK_TAG });
}

/** Finds `word` as a run of text inside a `[data-side="right"]` cell whose
 * own text includes `containing`, via a manual Range walk across the
 * cell's text nodes (textContent-based search would lose the exact
 * sub-range a click target needs). Tags the CONTAINING CELL (a text range
 * isn't itself an Element) so `verifiedClick` can confirm `elementFromPoint`
 * lands inside it. */
async function findWordAndTag(page, { scopeSelector = 'body', containing, word, nth = 0 }) {
  return page.evaluate(({ scopeSelector, containing, word, nth, TAG }) => {
    document.querySelectorAll(`[${TAG}]`).forEach((e) => e.removeAttribute(TAG));
    const scope = document.querySelector(scopeSelector) || document.body;
    const cells = Array.from(scope.querySelectorAll('[data-side="right"]'));
    const cell = cells.find((c) => c.textContent && c.textContent.includes(containing));
    if (!cell) return null;
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let full = '';
    let n;
    while ((n = walker.nextNode())) { nodes.push({ node: n, start: full.length }); full += n.nodeValue; }
    let searchFrom = 0;
    let idx = -1;
    for (let i = 0; i <= nth; i++) {
      idx = full.indexOf(word, searchFrom);
      if (idx === -1) return null;
      searchFrom = idx + word.length;
    }
    const startEntry = [...nodes].reverse().find((e) => e.start <= idx);
    const endPos = idx + word.length;
    const endEntry = [...nodes].reverse().find((e) => e.start <= endPos);
    if (!startEntry || !endEntry) return null;
    const range = document.createRange();
    range.setStart(startEntry.node, idx - startEntry.start);
    range.setEnd(endEntry.node, Math.min(endPos - endEntry.start, endEntry.node.nodeValue.length));
    const rect = range.getClientRects()[0] || range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;
    cell.setAttribute(TAG, '1');
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  }, { scopeSelector, containing, word, nth, TAG: CLICK_TAG });
}

/** The one place that actually clicks anything. `pos` is a tagged find
 * result ({x,y} in viewport coords, from one of the find* helpers above).
 * `crop` is the {x,y,w,h} region that will actually survive into the final
 * GIF — or, before a scene's true crop height is known yet, the best bound
 * available so far. A click outside `crop`, or a stale/wrong coordinate
 * where `document.elementFromPoint(x,y)` doesn't land on the tagged
 * element (something moved, another element covers it), THROWS rather than
 * logging and continuing: either is a scene geometry bug to fix, not
 * something to paper over by scrolling (this function never scrolls). The
 * drawn cursor (`moveTo`) and the real `page.mouse.click` always use the
 * exact same (x, y) — never two different points. */
async function verifiedClick(page, pos, label, crop, { ctrl = false } = {}) {
  if (!pos) throw new Error(`[click] ${label}: element not found`);
  if (pos.x < crop.x || pos.x > crop.x + crop.w || pos.y < crop.y || pos.y > crop.y + crop.h) {
    throw new Error(`[click] ${label}: OUTSIDE crop bounds (${pos.x},${pos.y}) vs crop ${JSON.stringify(crop)} — this is a scene geometry bug (fix the pre-take crop/scroll), not something to scroll around`);
  }
  const verified = await page.evaluate(({ x, y, TAG }) => {
    const el = document.elementFromPoint(x, y);
    const tagged = document.querySelector(`[${TAG}]`);
    const ok = !!(el && tagged && (el === tagged || tagged.contains(el) || el.contains(tagged)));
    if (tagged) tagged.removeAttribute(TAG);
    return ok;
  }, { x: pos.x, y: pos.y, TAG: CLICK_TAG });
  if (!verified) {
    throw new Error(`[click] ${label}: elementFromPoint(${pos.x},${pos.y}) is not the intended element — something else is covering the target`);
  }
  await moveTo(page, pos.x, pos.y);
  await page.waitForTimeout(150);
  await clickAt(page, pos.x, pos.y, { ctrl });
}

async function headerBarBottom(page) {
  return page.evaluate(() => { const hb = document.querySelector('[class*="headerBar"]'); return hb ? Math.ceil(hb.getBoundingClientRect().bottom) : 0; });
}
/** Takes every OTHER file's section out of the layout (`display: none`) and
 * scrolls `targetPath`'s to the top. Not `visibility: hidden`: a hidden file
 * still occupies its height above the target, so when a scene marks something
 * Viewed (a peek's own Viewed folds that declaration's file section) the
 * content above the target shrinks and the app's scroll compensation moves
 * the pane mid-take — which broke the "never scroll while recording" premise
 * (scene B, whose target `main.go` comes after `greet.go` and `words.go`). */
async function isolateFile(page, targetPath, allFiles = ALL_FILES) {
  await page.evaluate(({ all, targetPath }) => {
    for (const p of all) {
      const el = document.getElementById('file-' + encodeURIComponent(p));
      if (el) el.style.display = p === targetPath ? '' : 'none';
    }
  }, { all: allFiles, targetPath });
  await page.evaluate((targetPath) => { document.getElementById('file-' + encodeURIComponent(targetPath))?.scrollIntoView({ block: 'start' }); }, targetPath);
  await page.waitForTimeout(300);
}
async function sectionHeight(page, targetPath) {
  return page.evaluate((targetPath) => { const el = document.getElementById('file-' + encodeURIComponent(targetPath)); return el ? Math.ceil(el.getBoundingClientRect().height) : 0; }, targetPath);
}
async function hideViewedIsOff(page) {
  return page.evaluate(() => {
    try {
      const raw = localStorage.getItem('serpiff-ui-state');
      if (!raw) return true;
      return JSON.parse(raw)?.state?.hideViewed !== true;
    } catch { return true; }
  });
}
/** `sessionLabel` just needs to be a SUBSTRING of the session's own label
 * (`lib/sessionLabel.ts`'s `sessionTitle`: `#<number>[ <PR title>]` for a
 * `pull_request` session) — `#24` alone is enough to find PR #24's session
 * even before its title has been fetched from GitHub, unlike scenes A–D's
 * own `SESSION_LABEL`, which is PR #10's full title (fetched well before
 * this ever runs, so it's always there by the time this looks for it). Each
 * scene's `runScene` home is fresh and has exactly one session, so a
 * substring match is never ambiguous either way. */
async function openSession(page, sessionLabel = SESSION_LABEL) {
  await page.goto(BASE_URL + '/');
  await page.getByText(sessionLabel, { exact: false }).first().click();
  await page.waitForTimeout(1000);
  await setupCursor(page);
  await setCursorPos(page, lastPos.x, lastPos.y);
}

// ------------------------------------------------------------- capture ---

/** The "never scroll during a take" premise, checked instead of assumed:
 * `installScrollGuard` records the scroll position of the diff pane (the
 * nearest scrollable ancestor of the file sections) and of the window, and
 * logs every later scroll event on either; `assertNoScroll` throws if the
 * position changed at any point or differs from the baseline now. Installed
 * by `startCapture` (every animated scene) and checked by `stopCapture`. */
async function installScrollGuard(page) {
  await page.evaluate(() => {
    const section = document.querySelector('[id^="file-"]');
    let pane = section?.parentElement ?? null;
    while (pane && pane !== document.documentElement) {
      const o = getComputedStyle(pane).overflowY;
      if (o === 'auto' || o === 'scroll') break;
      pane = pane.parentElement;
    }
    if (pane === document.documentElement) pane = null;
    const g = { pane, base: pane ? pane.scrollTop : 0, winBase: window.scrollY, log: [] };
    document.addEventListener('scroll', (e) => {
      if (e.target === pane) g.log.push({ what: 'pane', top: pane.scrollTop });
      else if (e.target === document) g.log.push({ what: 'window', top: window.scrollY });
    }, true);
    window.__scrollGuard = g;
  });
}
async function assertNoScroll(page, label) {
  const r = await page.evaluate(() => {
    const g = window.__scrollGuard;
    if (!g) return { missing: true };
    return { paneFound: !!g.pane, base: g.base, now: g.pane ? g.pane.scrollTop : 0, winBase: g.winBase, winNow: window.scrollY, log: g.log };
  });
  if (r.missing) throw new Error(`[${label}] scroll guard was not installed`);
  if (!r.paneFound) throw new Error(`[${label}] scroll guard found no scrollable diff pane`);
  if (r.log.length || Math.abs(r.now - r.base) > 0.5 || Math.abs(r.winNow - r.winBase) > 0.5) {
    throw new Error(`[${label}] the page scrolled during the take (pane ${r.base} -> ${r.now}, window ${r.winBase} -> ${r.winNow}, ${r.log.length} scroll event(s): ${JSON.stringify(r.log.slice(0, 5))})`);
  }
}

async function startCapture(ctx, page) {
  await installScrollGuard(page);
  const cdp = await ctx.newCDPSession(page);
  const frames = [];
  cdp.on('Page.screencastFrame', (evt) => {
    frames.push({ buf: Buffer.from(evt.data, 'base64'), t: evt.metadata.timestamp });
    cdp.send('Page.screencastFrameAck', { sessionId: evt.sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height });
  return { cdp, frames, page };
}
async function stopCapture(cap) {
  await cap.cdp.send('Page.stopScreencast');
  await new Promise((r) => setTimeout(r, 150));
  await assertNoScroll(cap.page, 'scroll guard');
  return cap.frames;
}

/** Drops consecutive byte-identical frames, folding the dropped time into
 * the previous kept frame's duration (CDP screencast only fires on a real
 * repaint, so runs of identical frames should be rare, but a held pose or
 * a slow paint can still produce one worth collapsing). `endTime` is the
 * LAST raw frame's own CDP timestamp plus the fixed `END_HOLD_MS` — not a
 * separately measured wall-clock time — since nothing repaints during that
 * hold and no further frames arrive; it just stretches the final kept
 * frame's duration to cover the hold. */
function dedupe(frames, endTime) {
  const kept = [];
  for (const f of frames) {
    const prev = kept[kept.length - 1];
    if (prev && prev.buf.equals(f.buf)) continue;
    kept.push(f);
  }
  return kept.map((f, i) => ({ buf: f.buf, duration: Math.max((i + 1 < kept.length ? kept[i + 1].t : endTime) - f.t, 0.03) }));
}

/** Escapes a path for use inside an ffmpeg concat-demuxer `file '...'`
 * line: backslashes become forward slashes (Windows paths otherwise read
 * as escape sequences), and any literal `'` is closed/reopened/escaped as
 * `'\''` — the same trick used for single-quoting in POSIX shells, which
 * the concat demuxer's own quoting rules mirror. */
function escapeConcatPath(p) {
  return p.replace(/\\/g, '/').replace(/'/g, "'\\''");
}

function writeConcat(name, framesWithDur) {
  const dir = path.join(FRAMES_DIR, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const lines = [];
  framesWithDur.forEach((f, i) => {
    const p = path.join(dir, `f${String(i).padStart(4, '0')}.png`);
    fs.writeFileSync(p, f.buf);
    lines.push(`file '${escapeConcatPath(p)}'`);
    lines.push(`duration ${f.duration.toFixed(3)}`);
  });
  // The concat demuxer ignores the LAST entry's duration. Repeating the last
  // file once more works around that for the demuxer, but the GIF muxer then
  // gives the repeat the previous frame's delay again, so the end hold showed
  // twice. Instead, the last duration is returned for `encodeFromConcat` to
  // pass as the GIF muxer's `-final_delay`.
  const listPath = path.join(dir, 'list.txt');
  fs.writeFileSync(listPath, lines.join('\n') + '\n');
  const last = framesWithDur[framesWithDur.length - 1];
  return { listPath, finalDelayCs: last ? Math.min(Math.round(last.duration * 100), 65535) : 0 };
}

function ffmpeg(args) { execFileSync(FFMPEG, ['-y', ...args], { stdio: 'inherit' }); }

/** Builds the GIF directly from the concat PNG list — no lossy intermediate
 * video at any point. Playwright's own `recordVideo` (VP8, 4:2:0 chroma
 * subsampling) washes out colors and softens text, which is why this
 * pipeline captures losslessly via CDP screencast (see `startCapture`)
 * instead and goes straight from PNG frames to the final GIF.
 * `dither=none` keeps flat UI backgrounds and text edges clean — ffmpeg's
 * default dithering adds visible speckle noise to large flat areas and
 * softens glyph edges, which reads as blurry at GIF's 256-color depth. */
function encodeFromConcat(name, concat, cropX, cropY, cropW, cropH) {
  const { listPath, finalDelayCs } = concat;
  const palette = path.join(FRAMES_DIR, name, 'palette.png');
  const gif = path.join(OUT_DIR, `${name}.gif`);
  const crop = `crop=${cropW}:${cropH}:${cropX}:${cropY}`;
  ffmpeg(['-f', 'concat', '-safe', '0', '-i', listPath, '-vf', `${crop},palettegen=stats_mode=full:max_colors=256`, palette]);
  ffmpeg(['-f', 'concat', '-safe', '0', '-i', listPath, '-i', palette, '-lavfi', `${crop}[x];[x][1:v]paletteuse=dither=none`, '-fps_mode', 'vfr', '-final_delay', String(finalDelayCs), gif]);
  return { gif };
}

// ---------------------------------------------------------- scene runner -

/**
 * Common per-(scene,theme) skeleton: fresh home + server + session, one
 * page, silent setup (open session, `b`, isolate file, fix scroll ONCE),
 * then `run.fn(page, ctx, { cropY, sessionId })` does everything on-camera
 * — it's responsible for calling `startCapture`/`stopCapture` itself around
 * exactly the part that should be recorded (silent setup never touches the
 * CDP session, so the capture starts with zero lead-in frames to trim).
 * Returns whatever `run.fn` returns.
 */
async function runScene(key, targetPath, run) {
  const home = freshHome(key);
  activeHome = home;
  try {
    const server = await startServer(home);
    try {
      const session = await registerAndCreateSession(run.prNumber ?? DEFAULT_PR);
      const sessionId = session.id;
      const browser = await chromium.launch();
      try {
        const ctx = await browser.newContext({ viewport: VIEWPORT, colorScheme: run.theme });
        const page = await ctx.newPage();
        await openSession(page, run.sessionLabel ?? SESSION_LABEL);
        const hideViewedOff = await hideViewedIsOff(page);
        console.log(`[${key}-${run.theme}] hideViewed off at start: ${hideViewedOff}`);
        // Never press `h` — a fresh browser context/profile means this is
        // always the store's own default (false) anyway; if it's ever NOT
        // off, that's a real problem to report and investigate, not to
        // silently "fix" by toggling a key ourselves.
        if (!hideViewedOff) console.error(`[${key}-${run.theme}] ERROR: hideViewed was ON at take start — NOT pressing h, investigate instead.`);
        await page.keyboard.press('b');
        await page.waitForTimeout(300);
        await isolateFile(page, targetPath, run.allFiles ?? ALL_FILES);
        const cropY = await headerBarBottom(page);
        return await run.fn(page, ctx, { cropY, sessionId });
      } finally {
        await browser.close();
      }
    } finally {
      await stopServer(server);
    }
  } finally {
    teardownHome(home);
    activeHome = null;
  }
}

// ------------------------------------------------------------- scene A ---

async function sceneA(theme) {
  const targetPath = 'internal/greet/greet.go';
  const name = `viewed-${theme}`;
  const result = await runScene('a', targetPath, {
    theme,
    fn: async (page, ctx, { cropY }) => {
      // Max height for this scene is the INITIAL (fully expanded) state —
      // checking a decl only ever folds it smaller, so no pre-pass needed.
      const cropH = (await sectionHeight(page, targetPath)) + MARGIN_BOTTOM_PX;
      const cropW = CONTENT_W;
      const crop = { x: CONTENT_X, y: cropY, w: cropW, h: cropH };

      const cap = await startCapture(ctx, page);
      const decls = [
        { key: 'func:Greet', label: 'Greet' },
        { key: 'func:titleCase', label: 'titleCase' },
        { key: 'func:Farewell', label: 'Farewell' },
      ];
      for (const d of decls) {
        const pos = await findBySelector(page, `[id="${declId(targetPath, d.key)}"] input[aria-label="Viewed"]`);
        await verifiedClick(page, pos, `A:${d.label}`, crop);
        await page.waitForTimeout(900);
      }
      await page.waitForTimeout(END_HOLD_MS);
      const after = await page.evaluate((targetPath) => {
        const section = document.getElementById('file-' + encodeURIComponent(targetPath));
        const fileViewedInput = section?.querySelector('label input[type="checkbox"]');
        return { fileViewed: fileViewedInput ? fileViewedInput.checked : null, rowsVisible: section ? section.querySelectorAll('[data-side="right"]').length : -1 };
      }, targetPath);
      console.log(`[A-${theme}] end state:`, JSON.stringify(after));
      if (after.fileViewed !== true) console.error(`[A-${theme}] WARNING: file-level Viewed did not flip to true.`);
      if (after.rowsVisible !== 0) console.error(`[A-${theme}] WARNING: file did not visually collapse.`);

      const raw = await stopCapture(cap);
      // Frames' own duration continues past the hold naturally: nothing
      // repaints during `END_HOLD_MS`, so no more frames arrive, and the
      // last kept frame's duration is stretched to cover it (see `dedupe`).
      const realEnd = raw.length ? raw[raw.length - 1].t + END_HOLD_MS / 1000 : 0;
      const withDur = dedupe(raw, realEnd);
      const concat = writeConcat(name, withDur);
      const files = encodeFromConcat(name, concat, CONTENT_X, cropY, cropW, cropH);
      return { files, frameCount: withDur.length, cropW, cropH };
    },
  });
  console.log(`[A-${theme}] frame ${result.cropW}x${result.cropH}, frames=${result.frameCount}`);
  return result;
}

// ------------------------------------------------------------- scene B ---

/** Ctrl+clicks `word` (found via `findWordAndTag`) and waits for `[data-depth=
 * depth]` to actually appear, retrying the click if gopls hasn't finished
 * its lazy startup yet (docs/design.md §8: LSP starts on first use, and the
 * very first peek of a fresh session can need a few seconds). */
async function openPeekAndWait(page, { scopeSelector, containing, word, depth, crop }) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const pos = await findWordAndTag(page, { scopeSelector, containing, word });
    if (!pos) throw new Error(`could not find "${word}" (looking for "${containing}")`);
    await verifiedClick(page, pos, `B:open-${word}`, crop, { ctrl: true });
    try {
      await page.waitForSelector(`[data-depth="${depth}"]`, { timeout: 8000 });
      return;
    } catch {
      console.error(`[peek] "${word}" didn't open on attempt ${attempt}, retrying (gopls may still be starting)`);
    }
  }
  throw new Error(`peek for "${word}" never opened after 3 attempts`);
}

async function openGreetPeekChain(page, crop) {
  await openPeekAndWait(page, { containing: 'Greet(name, opts)', word: 'Greet', depth: 0, crop });
  await page.waitForTimeout(400);
  await openPeekAndWait(page, { scopeSelector: '[data-depth="0"]', containing: 'n := titleCase(name)', word: 'titleCase', depth: 1, crop });
  await page.waitForTimeout(400);
  await openPeekAndWait(page, { scopeSelector: '[data-depth="1"]', containing: 'splitWords(s)', word: 'splitWords', depth: 2, crop });
  await page.waitForTimeout(400);
}

// main.go's own call site of `Greet(name, opts)` — an arbitrary definition
// request fired directly at the LSP endpoint just to force gopls through
// its lazy startup before the UI's own peek-opening Ctrl+click needs it.
const WARMUP_LINE = 19;
const WARMUP_CHARACTER = 20;

/** gopls starts lazily on the session's first LSP request (docs/design.md
 * §8) — on a just-created session that's a multi-second cold start, too
 * slow for the UI's own peek-opening Ctrl+click to wait out gracefully.
 * Fire one definition request directly and wait for `lsp/status` to report
 * `ready` before doing anything peek-related in the UI. */
async function warmUpLsp(sessionId, timeoutMs = 120000) {
  // Since §42 the session's worktree is assigned (and, for a new slot,
  // created) after the session opens — the page's own open starts it — and
  // the language server only starts once it exists; until then the route
  // answers `starting` ("preparing the worktree"). Poll the definition
  // request itself until it succeeds, then confirm `languages.go` is `ready`.
  const t0 = Date.now();
  const url = `${BASE_URL}/api/sessions/${sessionId}/lsp/definition?path=main.go&line=${WARMUP_LINE}&character=${WARMUP_CHARACTER}`;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) {
        const j = await fetch(`${BASE_URL}/api/sessions/${sessionId}/lsp/status`).then((x) => x.json());
        if (j.languages?.go?.state === 'ready') return true;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.error('[lsp] did not report ready within timeout — peeks may fail');
  return false;
}

async function putState(sessionId, filePath, body) {
  const res = await fetch(`${BASE_URL}/api/sessions/${sessionId}/state/${filePath}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`PUT state ${filePath} (${JSON.stringify(body)}) failed: ${res.status}`);
}

async function sceneB(theme) {
  const targetPath = 'main.go';
  const name = `peek-${theme}`;
  const result = await runScene('b', targetPath, {
    theme,
    fn: async (page, ctx, { cropY, sessionId }) => {
      await warmUpLsp(sessionId);
      // Crop height isn't known yet at this point (measured below), so
      // bound pre-pass clicks by everything below the header instead of
      // the eventual (tighter) crop.
      const provisionalCrop = { x: CONTENT_X, y: cropY, w: CONTENT_W, h: VIEWPORT.height - cropY };

      // Silent pre-pass (not recorded): open the full 3-deep chain to
      // measure the scene's real max height, then close everything back
      // down via the same "mark Viewed" affordance the real take uses
      // (closes each peek), and reset the two files' Viewed/collapsed
      // state via the API — the take must start from nothing-Viewed same
      // as any other scene. This never scrolls the RECORDED page because
      // it all happens before capture starts and `isolateFile` re-fixes
      // the scroll position once more right after.
      await openGreetPeekChain(page, provisionalCrop);
      const maxHeight = await sectionHeight(page, targetPath);
      for (const depth of [2, 1, 0]) {
        const pos = await findBySelector(page, `[data-depth="${depth}"] input[aria-label="Viewed"]`);
        await verifiedClick(page, pos, `B-prepass:depth${depth}`, provisionalCrop);
        await page.waitForTimeout(300);
      }
      await putState(sessionId, 'internal/greet/greet.go', { viewed: false });
      await putState(sessionId, 'internal/greet/greet.go', { collapsed: false });
      await putState(sessionId, 'internal/greet/words.go', { viewed: false });
      await putState(sessionId, 'internal/greet/words.go', { collapsed: false });
      await page.reload();
      await page.waitForTimeout(1000);
      await setupCursor(page);
      await setCursorPos(page, lastPos.x, lastPos.y);
      // NOT pressing `b` again here: `sidebarPanel` (`null` = closed) is in the same
      // persisted zustand store as `hideViewed` (localStorage survives the
      // reload), so it's already hidden from the FIRST press back in
      // `runScene`'s own silent setup — pressing it again would toggle the
      // sidebar back ON.
      const stillCollapsed = await page.evaluate(() => {
        try { return JSON.parse(localStorage.getItem('serpiff-ui-state'))?.state?.sidebarPanel === null; } catch { return null; }
      });
      if (!stillCollapsed) { console.error('[B] sidebar was not still collapsed after reload — pressing b'); await page.keyboard.press('b'); await page.waitForTimeout(300); }
      await isolateFile(page, targetPath); // fixes the scroll position ONCE, for the rest of the scene

      const cropH = maxHeight + MARGIN_BOTTOM_PX;
      const cropW = CONTENT_W;
      const crop = { x: CONTENT_X, y: cropY, w: cropW, h: cropH };

      const cap = await startCapture(ctx, page);
      await openGreetPeekChain(page, crop);

      for (const depth of [2, 1, 0]) {
        const pos = await findBySelector(page, `[data-depth="${depth}"] input[aria-label="Viewed"]`);
        await verifiedClick(page, pos, `B:depth${depth}`, crop);
        await page.waitForTimeout(700);
      }
      await page.waitForTimeout(END_HOLD_MS);

      const finalCheck = await page.evaluate(() => document.querySelectorAll('[data-depth]').length);
      console.log(`[B-${theme}] peek panels still open at the end (expect 0):`, finalCheck);

      const raw = await stopCapture(cap);
      const realEnd = raw.length ? raw[raw.length - 1].t + END_HOLD_MS / 1000 : 0;
      const withDur = dedupe(raw, realEnd);
      const concat = writeConcat(name, withDur);
      const files = encodeFromConcat(name, concat, CONTENT_X, cropY, cropW, cropH);
      // Last-frame-in-frame check: the last captured (still-held) frame's
      // own section height must fit inside cropH — if it doesn't, geometry
      // was wrong and the scene really would run out of the crop.
      const lastSectionH = await sectionHeight(page, targetPath);
      console.log(`[B-${theme}] final main.go section height ${lastSectionH}px vs crop height ${cropH}px (${lastSectionH <= cropH ? 'OK, fits' : 'OVERFLOW'})`);
      return { files, frameCount: withDur.length, cropW, cropH };
    },
  });
  console.log(`[B-${theme}] frame ${result.cropW}x${result.cropH}, frames=${result.frameCount}`);
  return result;
}

// ------------------------------------------------------------- scene C ---

async function fetchThreads(sessionId) {
  const res = await fetch(`${BASE_URL}/api/sessions/${sessionId}/threads`);
  if (!res.ok) throw new Error(`GET threads failed: ${res.status}`);
  return res.json();
}

async function sceneC(theme) {
  const targetPath = 'docs/usage.md';
  const name = `markdown-${theme}`;
  const result = await runScene('c', targetPath, {
    theme,
    fn: async (page, ctx, { cropY, sessionId }) => {
      // Scene C is the only one that writes to GitHub (a real pending
      // review comment). If PR #10 already has a pending comment lying
      // around — left over from an interrupted previous run, or from
      // someone reviewing by hand — bail out loudly instead of mixing it
      // up with the one this take is about to create.
      const before = await fetchThreads(sessionId);
      const pendingBefore = (before.threads || []).flatMap((t) => t.comments || []).filter((c) => c.pending);
      if (pendingBefore.length) {
        throw new Error(
          `PR #10 already has ${pendingBefore.length} pending comment(s) before scene C started — ` +
            'resolve that manually first (gh pr view 10 -R noi/serpiff-examples), then rerun.',
        );
      }

      const heading = await page.evaluate(() => {
        const h = Array.from(document.querySelectorAll('h1, h2, h3, h4')).find((x) => x.textContent?.trim() === 'Options');
        if (!h) return null;
        const r = h.getBoundingClientRect();
        return { x: r.left + Math.min(r.width / 2, 60), y: r.top + r.height / 2 };
      });
      if (!heading) throw new Error('could not find the "Options" heading');

      // Crop height isn't known yet (measured below via the draft editor),
      // so bound the pre-pass clicks by everything below the header.
      const provisionalCrop = { x: CONTENT_X, y: cropY, w: CONTENT_W, h: VIEWPORT.height - cropY };

      // Silent pre-pass: open the DRAFT editor (no GitHub write at all) to
      // measure the scene's real max height, then Cancel it.
      const PLUS_SEL = '[aria-label="Add a comment" i]';
      await moveTo(page, heading.x, heading.y);
      await page.waitForTimeout(300);
      let plusPos = await findBySelector(page, PLUS_SEL);
      if (!plusPos) throw new Error('could not find the add-comment "+" control');
      await verifiedClick(page, plusPos, 'C-prepass:plus', provisionalCrop);
      await page.waitForTimeout(400);
      const draftHeight = await sectionHeight(page, targetPath);
      const cancelPos = await findByExactText(page, 'button', 'Cancel');
      if (cancelPos) await verifiedClick(page, cancelPos, 'C-prepass:cancel', provisionalCrop);
      await page.waitForTimeout(300);
      await isolateFile(page, targetPath); // re-fix scroll once more before recording

      // The saved comment CARD (with author/timestamp/pending badge/icons)
      // tends to run a little taller than the bare draft textarea — pad
      // generously rather than risk a cramped crop.
      const cropH = draftHeight + 60 + MARGIN_BOTTOM_PX;
      const cropW = CONTENT_W;
      const crop = { x: CONTENT_X, y: cropY, w: cropW, h: cropH };

      const cap = await startCapture(ctx, page);
      try {
        await moveTo(page, heading.x, heading.y);
        await page.waitForTimeout(400);
        plusPos = await findBySelector(page, PLUS_SEL);
        await verifiedClick(page, plusPos, 'C:plus', crop);
        await page.waitForTimeout(500);

        // Scoped to the file's own section: other textareas (hidden ones, the
        // right panel's) can come first in the DOM and sit at (0,0).
        const textareaPos = await findBySelector(page, 'textarea', `[id="file-${encodeURIComponent(targetPath)}"]`);
        await verifiedClick(page, textareaPos, 'C:textarea', crop);
        await page.keyboard.type('Maybe show an example of --shout output here?', { delay: 25 });
        await page.waitForTimeout(400);

        const submitPos = await findByExactText(page, 'button', 'Submit');
        await verifiedClick(page, submitPos, 'C:submit', crop);
        await page.waitForSelector('[data-rendered-mark="true"]', { timeout: 10000 });

        // Note the comment we just created so the `finally` below (and the
        // SIGINT handler, if we get interrupted before it runs) can delete
        // it even if something after this point throws.
        const afterSubmit = await fetchThreads(sessionId);
        const created = (afterSubmit.threads || [])
          .filter((t) => t.path === targetPath)
          .flatMap((t) => (t.comments || []).filter((c) => c.pending).map((c) => ({ threadId: t.id, commentId: c.id })));
        if (created.length) pendingCleanupComment = { sessionId, ...created[0] };

        const markPos = await findBySelector(page, '[data-rendered-mark="true"]');
        await verifiedClick(page, markPos, 'C:mark', crop);
        await page.waitForTimeout(600);
        await page.waitForTimeout(END_HOLD_MS);

        const raw = await stopCapture(cap);
        const realEnd = raw.length ? raw[raw.length - 1].t + END_HOLD_MS / 1000 : 0;
        const withDur = dedupe(raw, realEnd);
        const concat = writeConcat(name, withDur);
        const files = encodeFromConcat(name, concat, CONTENT_X, cropY, cropW, cropH);
        return { files, frameCount: withDur.length, cropW, cropH };
      } finally {
        // Guaranteed cleanup, on the SAME already-running server/session
        // (no second server just for this): delete EVERY pending comment
        // this take left on docs/usage.md, not just the one id captured
        // above — a thrown error mid-take must still never leave PR #10
        // dirty. The server itself only deletes comments with
        // `mine === true` (crates/server/src/routes/comments.rs), so this
        // can never touch someone else's comment even if one somehow
        // matched the filter below.
        let clean = false;
        try {
          const after = await fetchThreads(sessionId);
          const toDelete = (after.threads || [])
            .filter((t) => t.path === targetPath)
            .flatMap((t) => (t.comments || []).filter((c) => c.pending && c.mine).map((c) => ({ threadId: t.id, commentId: c.id })));
          for (const { threadId, commentId } of toDelete) {
            const res = await fetch(`${BASE_URL}/api/sessions/${sessionId}/threads/${threadId}/comments/${commentId}`, { method: 'DELETE' });
            console.log(`[C-${theme}] cleanup delete comment ${commentId} status:`, res.status);
          }
          const verify = await fetchThreads(sessionId);
          clean = !(verify.threads || [])
            .filter((t) => t.path === targetPath)
            .some((t) => (t.comments || []).some((c) => c.pending));
        } catch (e) {
          console.error(`[C-${theme}] cleanup FAILED: ${e.message} — check PR #10 manually (gh pr view 10 -R noi/serpiff-examples).`);
        }
        pendingCleanupComment = null;
        console.log(`[C-${theme}] PR #10 clean after cleanup: ${clean ? 'YES' : 'NO'}`);
        if (!clean) process.exitCode = 1;
      }
    },
  });
  console.log(`[C-${theme}] frame ${result.cropW}x${result.cropH}, frames=${result.frameCount}`);
  return result;
}

// ------------------------------------------------------------- scene D ---

/** A single still, not an animation: the whole diff of `ui/Card.tsx` (PR
 * #10 — the head branch wraps `<section>` in `<div className="frame">`,
 * wraps `<ul>` in `{items.length > 0 && ( … )}`, and changes `<h2>` to
 * `<h3>`), with nothing marked Viewed and nothing folded, so every
 * `RowKind::Whitespace` row (docs/design.md §2 "インデントだけの変更") sits on
 * screen at once next to the handful of real Added/Modified lines around it.
 * No cursor, no click — just `isolateFile`'s own settle wait, then a
 * `page.screenshot` clipped to the file's full rendered height. Written
 * straight to a lossless PNG; never touches the GIF/ffmpeg pipeline above. */
async function sceneD(theme) {
  const targetPath = 'ui/Card.tsx';
  const name = `indent-${theme}`;
  const result = await runScene('d', targetPath, {
    theme,
    fn: async (page, ctx, { cropY }) => {
      // No interaction happens on camera, so the cursor overlay `openSession`
      // draws (for the scenes that do click things) would just sit in shot
      // doing nothing — remove it before the shot.
      await page.evaluate(() => document.getElementById('__demo_cursor')?.remove());

      const cropH = (await sectionHeight(page, targetPath)) + MARGIN_BOTTOM_PX;
      const cropW = CONTENT_W;
      const outPath = path.join(OUT_DIR, `${name}.png`);
      await page.screenshot({ path: outPath, clip: { x: CONTENT_X, y: cropY, width: cropW, height: cropH } });
      return { file: outPath, cropW, cropH };
    },
  });
  console.log(`[D-${theme}] frame ${result.cropW}x${result.cropH} -> ${result.file}`);
  return result;
}

// ------------------------------------------------------------- scene E ---

/** Mirrors web/src/lib/paths.ts's own `encodePathSegments`: a literal `/`
 * stays a path separator in the URL, only each segment's own contents get
 * percent-encoded — the storybook routes below take the same `{*path}`
 * shape as `diff`/`source`/`blob`. */
function encodePathSegments(p) {
  return p.split('/').map(encodeURIComponent).join('/');
}

/** `GET /api/sessions/{id}/storybook/{*path}` (docs/design.md §21) — never
 * queues a build itself, just reports the current state. */
async function fetchStorybookStatus(sessionId, targetPath) {
  const res = await fetch(`${BASE_URL}/api/sessions/${sessionId}/storybook/${encodePathSegments(targetPath)}`);
  if (!res.ok) throw new Error(`GET storybook status failed: ${res.status}`);
  return res.json();
}

/** docs/design.md §21 "信頼": the SAME per-session trust flag Rust's own LSP
 * trust prompt uses (`POST /api/sessions/{id}/lsp/trust`, header
 * `X-Serpiff-Trust: 1` — `web/src/api/client.ts`'s own `TRUST_HEADER`).
 * PR #24 is the recording user's own PR, so serpiff's own GitHub-authorship
 * check (§8 "信頼") should trust the session automatically without this ever
 * doing anything — called unconditionally as a documented fallback (see
 * docs/images/recorder/README.md) for whoever runs this without that same
 * authorship (a different `gh auth` account, say), using the API directly
 * rather than clicking the UI's own "Trust this session" button so a
 * successful automatic trust and a manual fallback trust both leave the
 * SAME state behind before the on-camera part of this scene ever starts. */
async function ensureStorybookTrust(sessionId, targetPath) {
  const status = await fetchStorybookStatus(sessionId, targetPath);
  if (status.trusted) return status;
  console.log(`[e] session ${sessionId} was not auto-trusted — POSTing lsp/trust directly`);
  const res = await fetch(`${BASE_URL}/api/sessions/${sessionId}/lsp/trust`, { method: 'POST', headers: { 'X-Serpiff-Trust': '1' } });
  if (!res.ok) throw new Error(`POST lsp/trust failed: ${res.status}`);
  return fetchStorybookStatus(sessionId, targetPath);
}

/** `POST /api/sessions/{id}/storybook/{*path}` (docs/design.md §21) — queues
 * whichever side(s) need a build. Idempotent by design (that route's own
 * doc: "ビルド済み・ビルド中なら何もしない、失敗済みならやり直す"), so this is safe to
 * call unconditionally rather than relying on the UI's own auto-build effect
 * (`StorybookPanel`'s mount effect) having already fired — see
 * `waitForStorybookReady`'s own doc for why that race matters here. */
async function postStorybookBuild(sessionId, targetPath) {
  const res = await fetch(`${BASE_URL}/api/sessions/${sessionId}/storybook/${encodePathSegments(targetPath)}`, {
    method: 'POST',
    headers: { 'X-Serpiff-Storybook': '1' },
  });
  if (!res.ok) throw new Error(`POST storybook build failed: ${res.status}`);
  return res.json();
}

/** POSTs a build itself (see `postStorybookBuild`'s own doc) before polling
 * `GET storybook` (server-side truth, not the UI's own query cache) — a GET
 * taken right after clicking `Stories` can still observe `idle`/`idle` (the
 * UI's own auto-build effect hasn't run yet, or its own POST hasn't landed
 * server-side yet — every scene E take starts from a brand new
 * `SERPIFF_HOME`, so this is the FIRST ever status for this file, always
 * `idle`), and `idle` is not a terminal state to give up on the way
 * `absent`/`failed` are. Keeps polling until both sides are `ready`,
 * `absent` or `failed` (`settled` below), then insists both are actually
 * `ready` — Button.stories.tsx exists and is covered by `main.ts`'s `stories`
 * glob on both PR #24 branches, so `absent`/`failed` is a real problem to
 * stop and report, not something to paper over by screenshotting a
 * half-built panel. Each build runs its own `npm ci` in a fresh worktree
 * (docs/design.md §21 — never cached across runs, only npm's own package
 * cache is), so this timeout is generous for a cold npm cache; with a warm
 * one it settles in seconds (§21's own measured table). */
async function waitForStorybookReady(sessionId, targetPath, timeoutMs = 5 * 60 * 1000) {
  await postStorybookBuild(sessionId, targetPath);
  const settled = (s) => s === 'ready' || s === 'absent' || s === 'failed';
  const t0 = Date.now();
  let status = await fetchStorybookStatus(sessionId, targetPath);
  while (Date.now() - t0 < timeoutMs && !(settled(status.base.state) && settled(status.head.state))) {
    await new Promise((r) => setTimeout(r, 1000));
    status = await fetchStorybookStatus(sessionId, targetPath);
  }
  if (status.base.state !== 'ready' || status.head.state !== 'ready') {
    throw new Error(`[e] Storybook build did not reach ready on both sides within ${timeoutMs}ms: ${JSON.stringify(status)}`);
  }
  return status;
}

/** Finds the `Stories` toggle (`FileHeader.tsx`) INSIDE `targetPath`'s own
 * section specifically — several of PR #24's other changed files are ALSO
 * story files (each gets its own `Stories` toggle in its own header), and
 * `isolateFile` only takes them out of the layout (`display: none`, still
 * very much in the DOM), so a scope-free "find a button whose text is exactly
 * Stories" could tag the wrong file's toggle. Tags the match the same way
 * every other `find*` helper does, for `verifiedClick`. */
async function findStoriesToggle(page, targetPath) {
  return page.evaluate(({ targetPath, TAG }) => {
    document.querySelectorAll(`[${TAG}]`).forEach((e) => e.removeAttribute(TAG));
    const scope = document.getElementById('file-' + encodeURIComponent(targetPath));
    const btn = scope && Array.from(scope.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Stories');
    if (!btn) return null;
    btn.setAttribute(TAG, '1');
    const r = btn.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  }, { targetPath, TAG: CLICK_TAG });
}

/** Silent, off-camera geometry setup (no drawn cursor, no `verifiedClick` —
 * unlike every click elsewhere in this script, this never appears as motion
 * in the final still, only the END state does, so a plain Playwright
 * `Locator.focus()` + `page.keyboard.press('ArrowUp')` is used directly).
 * Focuses each of `targetPath`'s own story-pair resizers in turn and presses
 * ArrowUp far more times than any realistic height range needs —
 * `clampStoryFrameHeight`'s own MIN (120px) simply absorbs the excess —
 * shrinking every story pair down to the smallest legible size. Matched by
 * `aria-label` SUFFIX (`StoryFrame.tsx`'s own `Resize ${title} · ${name}
 * preview height`) rather than the story names, so this doesn't need to
 * know them up front either. */
async function shrinkAllStoryFrames(page) {
  const resizers = await page.locator('[role="separator"][aria-label$="preview height"]').all();
  for (const resizer of resizers) {
    await resizer.focus();
    for (let i = 0; i < 25; i++) await page.keyboard.press('ArrowUp');
  }
  return resizers.length;
}

/** Removes the dock's own per-side build-status row (`StorybookPanel.tsx`'s
 * `.sides`, "Base Ready" / "Head Ready") and every story pair AFTER the
 * first `keepCount` (DOM/`index.json` order, docs/design.md §21 "story の
 * 並び順") from the panel's OWN layout entirely — `display: none`, not
 * `visibility: hidden`, so the space they would have occupied disappears
 * too. Same "isolate what the shot is about, hide the rest" idea as
 * `isolateFile`'s own doc, just for the Storybook panel's own pieces
 * instead of the diff's file sections.
 *
 * `.sides` is found as the story list's own PREVIOUS sibling — not a
 * hardcoded child index of `.panel` (`StorybookPanel.tsx`'s own root) —
 * since that still holds even if an error/notice div
 * (`StorybookPanel.tsx`'s own `buildError`/`missing_in_index`) also
 * renders between them, which isn't the case for this fixture but isn't
 * assumed here either. Measured empirically (2026-09-28): once both
 * `.sides` and every story pair after `keepCount` are gone, `.panel`'s own
 * padding is the SAME above the first kept story and below the last one
 * (12px measured) — precisely the "same margin on both sides" the shot
 * wants, for free, from the panel's own CSS, rather than anything this
 * script has to manufacture or a scroll position it has to line up. */
async function isolateStorybookPanelStories(page, keepCount) {
  return page.evaluate((keepCount) => {
    const frames = Array.from(document.querySelectorAll('[role="separator"][aria-label$="preview height"]')).map((r) => r.parentElement);
    const stories = frames[0]?.parentElement; // <div className={styles.stories}>
    const sides = stories?.previousElementSibling; // <div className={styles.sides}>
    if (sides) sides.style.display = 'none';
    frames.slice(keepCount).forEach((f) => {
      f.style.display = 'none';
    });
  }, keepCount);
}

/** The dock's own header height and the Storybook panel's own natural
 * (content-driven) height, found by walking from the dock's resizer
 * (`role="separator"][aria-label="Resize Storybook panel"]`, unique in the
 * whole page) — the JSX renders `<>{resizer}<div className={styles.dock}>
 * <div className={styles.header}>…</div><div className={styles.body}>
 * <StorybookPanel/></div></div></>`, so `dockResizer.nextElementSibling
 * .children[0]`/`.children[1].children[0]` hold regardless of the CSS
 * module's own generated (hashed, build-specific) class names, which this
 * script never depends on. Meant to be read AFTER `isolateStorybookPanelStories`
 * so `panelHeight` is just Primary + the inter-card gap + Secondary + the
 * panel's own (now symmetric) padding — not the full 5-story height. */
async function storybookDockPanelLayout(page) {
  return page.evaluate(() => {
    const dockResizer = document.querySelector('[role="separator"][aria-label="Resize Storybook panel"]');
    const dock = dockResizer?.nextElementSibling;
    const header = dock?.children[0];
    const panel = dock?.children[1]?.children[0];
    if (!header || !panel) return null;
    return {
      headerHeight: header.getBoundingClientRect().height,
      panelHeight: panel.getBoundingClientRect().height,
    };
  });
}

/** Silent, off-camera precise resize (same convention as `shrinkAllStoryFrames`
 * — no drawn cursor, no `verifiedClick`, only the END state matters for a
 * still). Presses the dock's own resizer's ArrowUp/ArrowDown
 * (`StorybookDock.tsx`'s own keyboard handler treats ArrowUp as GROW — its
 * own doc: the resizer sits ABOVE the dock) the exact number of times
 * needed to land on `targetHeight` (already expected to be inside
 * `clampStorybookPanelHeight`'s own range), reading the CURRENT height
 * fresh from the DOM rather than assuming any particular starting point
 * (e.g. the store's own persisted default). */
async function setStorybookDockHeight(page, targetHeight) {
  const resizer = page.locator('[role="separator"][aria-label="Resize Storybook panel"]');
  await resizer.focus();
  const current = await page.evaluate(() => {
    const r = document.querySelector('[role="separator"][aria-label="Resize Storybook panel"]');
    return r.nextElementSibling.getBoundingClientRect().height;
  });
  const steps = Math.round((targetHeight - current) / RESIZER_KEYBOARD_STEP_PX);
  const key = steps >= 0 ? 'ArrowUp' : 'ArrowDown';
  for (let i = 0; i < Math.abs(steps); i++) await page.keyboard.press(key);
}

/**
 * A single still (Issue #161, docs/design.md §21) — `storybook/src/
 * components/Button.stories.tsx`'s diff (Primary's `args` changed, `Small`
 * removed and `Disabled` added) with its `Stories` panel open below,
 * from noi/serpiff-examples PR #24 (head `demo/storybook`, base
 * `demo/storybook-base` — a SEPARATE PR from every other scene's PR #10,
 * see `SCENE_E_PR`'s own doc).
 *
 * **Why only Primary and Secondary show**: Button.stories.tsx pairs FIVE
 * stories (Primary, Secondary, Large, Small, Disabled), but the shot is
 * about Primary's changed `args` (the base/head buttons read "Primary" vs.
 * "Primary button") — Large, Small (`removed`) and Disabled (`added`) would
 * just be noise, and (review finding) showing even a sliver of one of them
 * reads as "the panel keeps going", which isn't the point here.
 * `isolateStorybookPanelStories` removes the build-status row and every
 * story after `SCENE_E_VISIBLE_STORIES` from the panel's OWN layout
 * entirely, which — usefully — also leaves `.panel`'s own padding as a
 * SYMMETRIC margin above Primary and below Secondary (see that function's
 * own doc). `setStorybookDockHeight` then shrinks the dock to exactly fit
 * that trimmed panel (`storybookDockPanelLayout`'s `headerHeight +
 * panelHeight`), so the dock's own bottom border sits right at Secondary's
 * margin rather than leaving a taller, emptier dock below it.
 *
 * Shrinking the dock this way also means it no longer reaches all the way
 * to the viewport's own bottom edge the way scene D's own crop (or this
 * scene's own EARLIER design, before this trim) could rely on — the
 * `scrollPane` above it (docs/design.md's own diff pane) would otherwise
 * grow to fill the leftover room with a plain diff card floating in a lot
 * of blank space. So the LAST step is shrinking the viewport itself
 * (`page.setViewportSize`) down to exactly `cropY` + the diff's own height
 * + one `MARGIN_BOTTOM_PX` + the dock's own final height — the same
 * "measure real content, don't guess a fixed crop" approach every other
 * scene here uses, just applied to the whole window instead of only the
 * screenshot's `clip`.
 */
async function sceneE(theme) {
  const targetPath = SCENE_E_TARGET;
  const name = `storybook-${theme}`;
  const result = await runScene('e', targetPath, {
    theme,
    prNumber: SCENE_E_PR,
    sessionLabel: SCENE_E_SESSION_LABEL,
    allFiles: SCENE_E_FILES,
    fn: async (page, ctx, { cropY, sessionId }) => {
      await ensureStorybookTrust(sessionId, targetPath);

      const provisionalCrop = { x: CONTENT_X, y: cropY, w: CONTENT_W, h: VIEWPORT.height - cropY };
      const storiesPos = await findStoriesToggle(page, targetPath);
      await verifiedClick(page, storiesPos, 'E:stories-toggle', provisionalCrop);
      await page.waitForTimeout(500);

      const status = await waitForStorybookReady(sessionId, targetPath);
      console.log(`[E-${theme}] build ready, ${status.stories.length} story pair(s)`);

      // The UI's own query (`useStorybookStatus`) polls on its own
      // interval while a build is in progress — the API above already
      // confirmed the SERVER thinks both sides are ready, but give the
      // page a moment to catch up and actually render all of the story
      // pairs before touching their resizers.
      for (let i = 0; i < 20; i++) {
        const count = await page.locator('[role="separator"][aria-label$="preview height"]').count();
        if (count >= status.stories.length) break;
        await page.waitForTimeout(500);
      }

      await shrinkAllStoryFrames(page);
      await isolateStorybookPanelStories(page, SCENE_E_VISIBLE_STORIES);
      await page.waitForTimeout(200);

      const layout = await storybookDockPanelLayout(page);
      if (!layout) {
        throw new Error(`[E-${theme}] could not measure the Storybook dock's own header/panel`);
      }
      const neededDockHeight = Math.min(
        STORYBOOK_PANEL_MAX_PX,
        Math.max(STORYBOOK_PANEL_MIN_PX, Math.round(layout.headerHeight + layout.panelHeight)),
      );
      await setStorybookDockHeight(page, neededDockHeight);
      await page.waitForTimeout(200);

      // No interaction happens on camera (same reasoning as scene D) — the
      // cursor overlay would just sit in shot doing nothing.
      await page.evaluate(() => document.getElementById('__demo_cursor')?.remove());

      // See this function's own doc for why the viewport itself (not just
      // the screenshot's `clip`) needs to shrink once the dock no longer
      // reaches the viewport's own bottom edge on its own.
      // The footer bar (docs/design.md §38) is the window's last row under the
      // body: the viewport needs its height too, and the clip leaves it out.
      const footerHeight = await page.evaluate(() => Math.round(window.innerHeight - document.querySelector('[class*="_body_"]').getBoundingClientRect().bottom));
      const diffHeight = await sectionHeight(page, targetPath);
      const newViewportHeight = Math.round(cropY + diffHeight + MARGIN_BOTTOM_PX + neededDockHeight + footerHeight);
      await page.setViewportSize({ width: VIEWPORT.width, height: newViewportHeight });
      await page.waitForTimeout(300);

      const cropW = CONTENT_W;
      const cropH = newViewportHeight - cropY - footerHeight;
      const outPath = path.join(OUT_DIR, `${name}.png`);
      await page.screenshot({ path: outPath, clip: { x: CONTENT_X, y: cropY, width: cropW, height: cropH } });
      return { file: outPath, cropW, cropH };
    },
  });
  console.log(`[E-${theme}] frame ${result.cropW}x${result.cropH} -> ${result.file}`);
  return result;
}

// ------------------------------------------------------------- scene F ---

/** `git rev-parse --verify` on each of the three branches, as LOCAL
 * branches (`refs/heads/<name>`, not `refs/remotes/origin/<name>`) — a
 * plain `git clone` of a local path only ever carries over `refs/heads/*`
 * (see `cloneExamplesForSceneF`'s own doc), so a branch that only exists as
 * a fetched `origin/*` ref on EXAMPLES_DIR would silently produce a clone
 * missing it, and every step after would fail with a confusing git error
 * far from the actual cause. Checked up front instead, with a message that
 * points at docs/images/recorder/README.md's own prerequisites (which also
 * has the exact command to create/update these three). */
function checkSceneFBranchesExist() {
  const missing = [SCENE_F_BASE_BRANCH, SCENE_F_PUSH1_BRANCH, SCENE_F_PUSH2_BRANCH].filter((branch) => {
    try {
      execFileSync('git', ['rev-parse', '--verify', `refs/heads/${branch}`], { cwd: EXAMPLES_DIR, stdio: 'ignore' });
      return false;
    } catch {
      return true;
    }
  });
  if (missing.length) {
    throw new Error(
      `EXAMPLES_DIR (${EXAMPLES_DIR}) is missing these as LOCAL branches: ${missing.join(', ')} — ` +
        'see docs/images/recorder/README.md\'s prerequisites (scene f) for the command to create/update them.',
    );
  }
}

/** Clones EXAMPLES_DIR itself (fast, local, no network — a plain `git
 * clone` of a local path just copies objects and carries over `refs/heads/*`
 * as the new clone's `origin/*`), so `SCENE_F_{BASE,PUSH1,PUSH2}_BRANCH`
 * come along as `origin/demo/since-viewed-{base,1}`/`origin/demo/since-viewed`
 * for free — this is exactly why those three need to be LOCAL branches on
 * EXAMPLES_DIR, not just fetched ones (see this file's own prerequisites
 * comment at the top, and `checkSceneFBranchesExist`, called before this).
 * `git remote set-url` then repoints the clone's own `origin` at the REAL
 * github.com remote (read off EXAMPLES_DIR's own `origin`, whatever form
 * it's in) — the clone's objects don't change, but `register_repo`
 * (`crates/core/src/session.rs`) rejects a non-github.com origin outright,
 * and a local clone's `origin` is a filesystem path.
 *
 * Creates TWO local branches: `SCENE_F_LOCAL_BRANCH`, pointed at push 1 (the
 * session is about to be told to track THIS one by name, and
 * `advanceSceneFBranch` moves it to push 2 later, standing in for "a push
 * landed"), and `SCENE_F_BASE_LOCAL_BRANCH`, pointed at push 0 and never
 * moved — passed as the session's own `base_ref` instead of
 * `origin/${SCENE_F_BASE_BRANCH}` so that ref's own doc's `best_effort_fetch_base`
 * concern never applies (see `SCENE_F_BASE_LOCAL_BRANCH`'s own doc). */
function cloneExamplesForSceneF() {
  checkSceneFBranchesExist();
  const dir = path.join(RUN_TMP_ROOT, 'since-viewed-src');
  fs.rmSync(dir, { recursive: true, force: true });
  execFileSync('git', ['clone', '--quiet', EXAMPLES_DIR, dir]);
  const githubOrigin = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: EXAMPLES_DIR, encoding: 'utf8' }).trim();
  execFileSync('git', ['remote', 'set-url', 'origin', githubOrigin], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['branch', SCENE_F_LOCAL_BRANCH, `origin/${SCENE_F_PUSH1_BRANCH}`], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['branch', SCENE_F_BASE_LOCAL_BRANCH, `origin/${SCENE_F_BASE_BRANCH}`], { cwd: dir, stdio: 'ignore' });
  return dir;
}

/** Stands in for "push 2 landed": force-moves `SCENE_F_LOCAL_BRANCH`'s own
 * ref, in the clone `repoDir`, from push 1 to push 2. Nothing else about
 * the clone (its own checked-out branch, its working tree) changes — a
 * `local_branch` session only ever reads `refs/heads/<name>` by name
 * (`crates/core/src/git.rs`'s `branch_sha`), never the checkout. */
function advanceSceneFBranch(repoDir) {
  execFileSync('git', ['branch', '--force', SCENE_F_LOCAL_BRANCH, `origin/${SCENE_F_PUSH2_BRANCH}`], { cwd: repoDir, stdio: 'ignore' });
}

async function registerRepo(repoPath) {
  const res = await api(BASE_URL + '/api/repos', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: repoPath }) });
  const repo = await res.json();
  if (!res.ok) throw new Error('register repo failed: ' + JSON.stringify(repo));
  return repo;
}

/** `POST /api/sessions` with `kind: { type: 'local_branch', name }`
 * (`SessionKind::LocalBranch`, `#[serde(tag = "type", rename_all =
 * "snake_case")]` — crates/core/src/model.rs) — the API scene F reviews
 * through, never a PR. */
async function createLocalBranchSession(repoId, branchName, baseRef) {
  const res = await fetch(BASE_URL + '/api/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo_id: repoId, kind: { type: 'local_branch', name: branchName }, base_ref: baseRef }),
  });
  const session = await res.json();
  if (!res.ok) throw new Error('create local_branch session failed: ' + JSON.stringify(session));
  return session;
}

/** `PUT /api/sessions/{id}/state/{*path}` for one declaration — the exact
 * same `{ decl, viewed: true, collapsed: true }` patch `FileDiffSection.tsx`'s
 * own Viewed checkbox handler sends (docs/design.md §6 "伝播"), just over
 * the raw API instead of a UI click: scene F never clicks anything before
 * the branch moves, since the whole point is to mark these Viewed BEFORE
 * push 2 exists. `SCENE_F_TARGET` is plain ASCII with no character
 * `encodePathSegments` (scene E's own helper) would touch, so it's used
 * directly in the URL here. */
async function putDeclViewed(sessionId, path_, decl) {
  const res = await fetch(`${BASE_URL}/api/sessions/${sessionId}/state/${path_}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decl, viewed: true, collapsed: true }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`PUT state ${path_} decl ${decl} failed: ${JSON.stringify(json)}`);
  return json;
}

/** `POST /api/sessions/{id}/refresh` — for a `local_branch` session this
 * never touches GitHub at all (`crates/server/src/routes/sessions.rs`'s own
 * `refresh_session` doc), it just re-resolves `refs/heads/<name>` in the
 * registered repo, which `advanceSceneFBranch` already moved to push 2, and
 * reconciles `decl_states` against the new outline (docs/design.md §6
 * "push 追従（refresh）の照合"). Returns the `RefreshOutcome` JSON
 * (`{ type: 'updated', old_head, new_head }` or `{ type: 'unchanged' }`). */
async function refreshSceneFSession(sessionId) {
  const res = await fetch(`${BASE_URL}/api/sessions/${sessionId}/refresh`, { method: 'POST' });
  const json = await res.json();
  if (!res.ok) throw new Error('refresh failed: ' + JSON.stringify(json));
  return json;
}

/** `DeclControls`'s `from viewed` / `from base` pill (`components/DiffView/
 * DeclControls.tsx`) has no `aria-label`/`data-*` hook of its own — its text
 * content IS its state (`from viewed` vs. `from base`), and it shares that
 * text with every other since-viewed unit's own pill in the same file (here,
 * `header`'s). Scoped to `func:Load`'s own container via its stable
 * `declDomId(path, key)` (`decl-${encodeURIComponent(path)}-${encodeURIComponent(key)}`
 * — same id whether that container is currently the since-viewed heading row,
 * the plain anchor row, or the folded row, `lib/domId.ts`), so this can never
 * click `header`'s own pill by mistake. */
function loadPillScope(targetPath) {
  return `[id="${declId(targetPath, 'func:Load')}"]`;
}

/**
 * An animation (Issue #113, docs/design.md §6 "前回 Viewed 時点との差分") —
 * `internal/config/load.go`'s `Load` on a THROWAWAY `local_branch` session
 * (`SCENE_F_LOCAL_BRANCH`'s own doc above has the full three-branch story),
 * after `func:Load` (and every other changed unit) was marked Viewed at
 * push 1 and the branch was then moved to push 2 — entirely through the
 * API, with no PR and no browser open yet, so the "Viewed happened, then a
 * push landed" sequence is real, not staged after the fact by clicking
 * Viewed on an already-since-viewed diff. Once the page opens, the on-camera
 * part clicks `Load`'s own `from viewed`/`from base` pill back and forth:
 * `from viewed` (the default — only what changed since Viewed is colored) →
 * `from base` (the plain diff against the session's base — every line that
 * differs from base, including `data = normalize(data)`, colors) → back to
 * `from viewed`. `header` (the file's own import block) is a SEPARATE
 * since-viewed unit with its own independent pill (`declDomId`'s own doc) —
 * this scene deliberately never clicks it, so it stays on `from viewed` for
 * the whole take. Clicking it too would mean two controls changing at once
 * for no added information (its own diff is a one-line `log`→`fmt` import
 * swap either way), so leaving it alone keeps the shot about `Load` alone.
 *
 * Unlike scenes D/E, this scene doesn't reuse `runScene` — its setup (a
 * `local_branch` session on a throwaway clone, Viewed PUTs, a moved branch
 * ref, a refresh, ALL before opening a page) is too different from
 * `runScene`'s shared "open session → `b` → isolate file" skeleton to be
 * worth forcing through the same shape. It still reuses `runScene`'s own
 * lower-level pieces (`freshHome`/`startServer`/`stopServer`/`teardownHome`/
 * `openSession`/`isolateFile`/`sectionHeight`/`headerBarBottom`), plus the
 * same CDP-screencast → ffmpeg pipeline scenes A/B/C use
 * (`startCapture`/`stopCapture`/`dedupe`/`writeConcat`/`encodeFromConcat`) —
 * only the PR-shaped registration step is bespoke.
 *
 * Verifies the since-viewed state over the plain API (`GET .../diff/*path`,
 * `DeclEntry.since_viewed`/`changed_since_viewed`) before ever touching
 * Playwright — a wrong decl key or a hash that happened to match would
 * otherwise only surface as "the recording doesn't look right", after
 * paying for a browser launch.
 */
async function sceneF(theme) {
  const targetPath = SCENE_F_TARGET;
  const name = `since-viewed-${theme}`;
  // A long `poll_interval_secs` (default 60s) keeps the server's own
  // background poller from refreshing this session on its own, between
  // `advanceSceneFBranch` and this scene's own explicit `refresh` call —
  // that race would make `refreshSceneFSession` observe `unchanged` (head
  // already moved by the poller) instead of the `updated` this scene checks
  // for below, even though the underlying decl-state reconciliation would
  // still be correct either way.
  const home = freshHome('f', 'poll_interval_secs = 3600\n');
  activeHome = home;
  const repoDir = cloneExamplesForSceneF();
  activeSceneFRepoDir = repoDir;
  try {
    const server = await startServer(home);
    try {
      const repo = await registerRepo(repoDir);
      const session = await createLocalBranchSession(repo.id, SCENE_F_LOCAL_BRANCH, SCENE_F_BASE_LOCAL_BRANCH);
      const sessionId = session.id;

      for (const decl of SCENE_F_DECLS) {
        await putDeclViewed(sessionId, targetPath, decl);
      }

      advanceSceneFBranch(repoDir);
      const outcome = await refreshSceneFSession(sessionId);
      console.log(`[F-${theme}] refresh outcome: ${JSON.stringify(outcome)}`);
      if (outcome.type !== 'updated') {
        throw new Error(`[F-${theme}] expected refresh to report a moved head, got: ${JSON.stringify(outcome)}`);
      }

      const diffRes = await fetch(`${BASE_URL}/api/sessions/${sessionId}/diff/${targetPath}`);
      const diff = await diffRes.json();
      if (!diffRes.ok) throw new Error(`GET diff ${targetPath} failed: ${JSON.stringify(diff)}`);
      const declSummary = (diff.decls ?? []).map((d) => ({ key: d.key, viewed: d.viewed, changed_since_viewed: d.changed_since_viewed, since_viewed: d.since_viewed }));
      console.log(`[F-${theme}] decls after refresh:`, JSON.stringify(declSummary));
      for (const key of ['func:Load', 'header']) {
        const d = declSummary.find((x) => x.key === key);
        if (!d || !d.since_viewed || d.viewed) {
          throw new Error(`[F-${theme}] expected ${key} to be an unviewed since_viewed unit, got: ${JSON.stringify(d)}`);
        }
      }
      for (const key of ['func:normalize', 'func:parse']) {
        const d = declSummary.find((x) => x.key === key);
        if (!d || !d.viewed || d.changed_since_viewed) {
          throw new Error(`[F-${theme}] expected ${key} to stay viewed and unchanged (push 2 doesn't touch it), got: ${JSON.stringify(d)}`);
        }
      }

      const browser = await chromium.launch();
      try {
        const ctx = await browser.newContext({ viewport: VIEWPORT, colorScheme: theme });
        const page = await ctx.newPage();
        await openSession(page, SCENE_F_LOCAL_BRANCH);
        await page.keyboard.press('b');
        await page.waitForTimeout(300);
        await isolateFile(page, targetPath, [targetPath]);
        const cropY = await headerBarBottom(page);
        const loadScope = loadPillScope(targetPath);

        // Crop height isn't known yet (the from-base diff can run a
        // different number of lines than the from-viewed one), so bound the
        // pre-pass clicks by everything below the header, same as scenes
        // B/C's own pre-pass crop.
        const provisionalCrop = { x: CONTENT_X, y: cropY, w: CONTENT_W, h: VIEWPORT.height - cropY };

        // Silent pre-pass (not recorded): measure the file section's real
        // height in BOTH from-viewed (the default) and from-base states,
        // then toggle back to from-viewed and re-fix the scroll position —
        // mirrors scene B's own "measure every state, then reset" pre-pass.
        const heightFromViewed = await sectionHeight(page, targetPath);
        let pillPos = await findByExactText(page, 'button', 'from viewed', loadScope);
        await verifiedClick(page, pillPos, 'F-prepass:to-base', provisionalCrop);
        await page.waitForTimeout(300);
        const heightFromBase = await sectionHeight(page, targetPath);
        pillPos = await findByExactText(page, 'button', 'from base', loadScope);
        await verifiedClick(page, pillPos, 'F-prepass:to-viewed', provisionalCrop);
        await page.waitForTimeout(300);
        await isolateFile(page, targetPath, [targetPath]); // fixes the scroll position ONCE, for the rest of the scene

        const cropH = Math.max(heightFromViewed, heightFromBase) + MARGIN_BOTTOM_PX;
        const cropW = CONTENT_W;
        const crop = { x: CONTENT_X, y: cropY, w: cropW, h: cropH };

        const cap = await startCapture(ctx, page);
        // Shorter than END_HOLD_MS — see SCENE_F_START_HOLD_MS.
        await page.waitForTimeout(SCENE_F_START_HOLD_MS); // hold: from viewed (starting state)
        pillPos = await findByExactText(page, 'button', 'from viewed', loadScope);
        await verifiedClick(page, pillPos, 'F:to-base', crop);
        await page.waitForTimeout(1600); // hold: from base
        pillPos = await findByExactText(page, 'button', 'from base', loadScope);
        await verifiedClick(page, pillPos, 'F:to-viewed', crop);
        await page.waitForTimeout(SCENE_F_END_HOLD_MS); // hold: back to from viewed (loops cleanly)

        // Not just `.querySelector('button')` — the decl's own container also
        // has OTHER buttons (e.g. a fold chevron), so this picks out the one
        // whose text is actually a since-viewed pill state, the same way
        // `findByExactText` locates it for clicking.
        const finalPillText = await page.evaluate((scope) => {
          const root = document.querySelector(scope);
          const btn = root && Array.from(root.querySelectorAll('button')).find((b) => ['from viewed', 'from base'].includes((b.textContent || '').trim()));
          return btn ? btn.textContent.trim() : null;
        }, loadScope);
        console.log(`[F-${theme}] pill text at end (expect "from viewed"): ${finalPillText}`);
        if (finalPillText !== 'from viewed') console.error(`[F-${theme}] WARNING: pill did not return to "from viewed" — the GIF will not loop cleanly.`);

        const raw = await stopCapture(cap);
        const realEnd = raw.length ? raw[raw.length - 1].t + SCENE_F_END_HOLD_MS / 1000 : 0;
        const withDur = dedupe(raw, realEnd);
        const concat = writeConcat(name, withDur);
        const files = encodeFromConcat(name, concat, CONTENT_X, cropY, cropW, cropH);
        console.log(`[F-${theme}] frame ${cropW}x${cropH}, frames=${withDur.length}`);
        return { files, frameCount: withDur.length, cropW, cropH };
      } finally {
        await browser.close();
      }
    } finally {
      await stopServer(server);
    }
  } finally {
    teardownHome(home, repoDir);
    rmSyncReported(repoDir, 'scene f examples clone');
    activeHome = null;
    activeSceneFRepoDir = null;
  }
}

// ------------------------------------------------------- scenes G and H ---

// Scenes G (Questions, docs/design.md §41) and H (Suggestions, §24) are stills
// of the CARDS those two features put under a diff row — not of the right
// panel's Questions / Suggestions sections. Both need a real answer from the
// local `claude` CLI (`[suggestions] command`, default `claude`), so each is
// asked ONCE per run, in one server and one session, and the light and dark
// stills are both taken from that same answer (`page.emulateMedia` swaps the
// theme; the page is not reloaded in between). Neither route writes to
// GitHub: they only read the PR's title/body/threads; a suggestion reaches
// GitHub only through Accept (`POST .../suggestions/{id}/accept`), which this
// script never calls.
const SCENE_G_TARGET = 'internal/greet/greet.go';
// Farewell's `return "Bye, " + titleCase(name)` (right side, PR #10's head):
// `Bye` sits a few lines above in the same file, so the answer can be read off
// the file the model is given, and this is far from the two pending review
// comments that PR #10 carries on Greet (lines 19 and 21), which a card here
// must not share a screen with.
const SCENE_G_LINE = 38;
const SCENE_G_QUESTION = 'Bye() above already says goodbye. How is Farewell different, and should the two share code?';
const SCENE_H_PREFERRED_TARGET = 'internal/greet/greet.go';
const CARD_VIEWPORT_HEIGHT = 1800;
const CLAUDE_TIMEOUT_MS = 8 * 60 * 1000;
const AI_HEADERS = { 'Content-Type': 'application/json', 'X-Serpiff-Suggestions': '1' };

async function jsonOrThrow(res, what) {
  const text = await res.text();
  if (!res.ok) throw new Error(`${what} failed: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

async function pollUntil(what, fn, timeoutMs = CLAUDE_TIMEOUT_MS) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`${what} did not finish within ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 1500));
  }
}

/** Opens PR #10's session on a fresh home, runs `ask(sessionId, headSha)`
 * (the real `claude` call, over the API, before any page exists), then opens
 * the page with the result already in the DB, isolates `targetPath` and hands
 * `shoot(page, { cropY })` an isolated page. The caller's `shoot` takes the
 * stills for every theme. */
async function runCardScene(key, targetPath, ask, shoot) {
  const home = freshHome(key);
  activeHome = home;
  try {
    const server = await startServer(home);
    try {
      const session = await registerAndCreateSession(DEFAULT_PR);
      const sessionId = session.id;
      const detail = await jsonOrThrow(await fetch(`${BASE_URL}/api/sessions/${sessionId}`), 'GET session');
      const result = await ask(sessionId, detail.head_sha);
      const browser = await chromium.launch();
      try {
        const ctx = await browser.newContext({ viewport: VIEWPORT, colorScheme: 'light' });
        const page = await ctx.newPage();
        await openSession(page);
        await page.keyboard.press('b');
        await page.waitForTimeout(300);
        // Tall enough that the file, its cards and a bottom margin all sit above
        // the footer bar (`shootCards` throws if its clip would reach the footer, the
        // diff pane's bottom or the viewport's bottom).
        await page.setViewportSize({ width: VIEWPORT.width, height: CARD_VIEWPORT_HEIGHT });
        await page.waitForTimeout(300);
        // `targetPath` may depend on what the run came back with (scene H).
        const target = typeof targetPath === 'function' ? targetPath(result) : targetPath;
        await isolateFile(page, target);
        // No interaction happens on camera: the cursor overlay would only sit in shot.
        await page.evaluate(() => document.getElementById('__demo_cursor')?.remove());
        const cropY = await headerBarBottom(page);
        await shoot(page, { cropY, sessionId, result, target });
      } finally {
        await browser.close();
      }
    } finally {
      await stopServer(server);
    }
  } finally {
    teardownHome(home);
    activeHome = null;
  }
}

/** Moves `src` to `dest`; across filesystems (`EXDEV`) copies then unlinks. */
function moveFile(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.copyFileSync(src, dest);
    fs.unlinkSync(src);
  }
}

/** Screenshots, for each theme, the target file's whole section — from its
 * heading row, frame included (like scene D) — down to the bottom of the last
 * `cardSelector` match, `CONTENT_W` wide (the section plus its 12px margins).
 * Only a clip of the page; any `display: none` on other cards was done by the
 * caller beforehand. Throws if the number of matching cards isn't
 * `expectedCards`, or if the clip would start above the header bar (`cropY`)
 * or end below the footer, the diff pane or the viewport. Both themes are
 * written to a temp dir first and moved into OUT_DIR together once both
 * exist, so a failure never leaves one theme new and the other old. */
async function shootCards(page, { targetPath, cardSelector, name, themes, cropY, expectedCards }) {
  const MARGIN = 12; // the section's own margin to the pane, as scene D shows it
  const staged = [];
  for (const theme of themes) {
    await page.emulateMedia({ colorScheme: theme });
    await page.waitForTimeout(400);
    const box = await page.evaluate(({ targetPath, cardSelector }) => {
      const section = document.getElementById('file-' + encodeURIComponent(targetPath));
      const cards = section ? Array.from(section.querySelectorAll(cardSelector)) : [];
      if (!section || !cards.length) return null;
      const s = section.getBoundingClientRect();
      const last = cards[cards.length - 1].getBoundingClientRect();
      // The footer is the window's last row under the body (docs/design.md §38).
      const bodyBottom = document.querySelector('[class*="_body_"]').getBoundingClientRect().bottom;
      const paneBottom = document.querySelector('[class*="_diffArea_"]').getBoundingClientRect().bottom;
      return { bottom: last.bottom, n: cards.length, sectionTop: s.top, sectionBottom: s.bottom, limit: Math.min(bodyBottom, paneBottom, window.innerHeight) };
    }, { targetPath, cardSelector });
    if (!box) throw new Error(`[${name}-${theme}] no "${cardSelector}" card found in ${targetPath}`);
    if (box.n !== expectedCards) throw new Error(`[${name}-${theme}] expected ${expectedCards} card(s) in ${targetPath}, found ${box.n}`);
    const y = Math.floor(box.sectionTop - MARGIN);
    // A card at the very end of the file takes the section's bottom edge with it.
    const bottom = Math.ceil(box.sectionBottom - box.bottom < 80 ? box.sectionBottom + MARGIN : box.bottom + MARGIN_BOTTOM_PX);
    if (y < cropY) throw new Error(`[${name}-${theme}] the clip would start at ${y}px, above the header bar's bottom (${cropY}px)`);
    if (bottom > box.limit) throw new Error(`[${name}-${theme}] the clip would end at ${bottom}px, below the footer / diff pane / viewport (${box.limit}px) — raise CARD_VIEWPORT_HEIGHT`);
    const tmp = path.join(RUN_TMP_ROOT, `${name}-${theme}.png`);
    await page.screenshot({ path: tmp, clip: { x: CONTENT_X, y, width: CONTENT_W, height: bottom - y } });
    staged.push({ tmp, dest: path.join(OUT_DIR, `${name}-${theme}.png`) });
  }
  for (const { tmp, dest } of staged) {
    moveFile(tmp, dest);
    console.log(`[${name}] ${dest}`);
  }
  return staged.map((x) => x.dest);
}

async function sceneG(themes) {
  await runCardScene(
    'g',
    SCENE_G_TARGET,
    async (sessionId, headSha) => {
      const body = { path: SCENE_G_TARGET, side: 'right', line: SCENE_G_LINE, head_sha: headSha, question: SCENE_G_QUESTION, model: 'sonnet' };
      const posted = await jsonOrThrow(await fetch(`${BASE_URL}/api/sessions/${sessionId}/questions`, { method: 'POST', headers: AI_HEADERS, body: JSON.stringify(body) }), 'POST questions');
      console.log(`[G] asked (thread ${posted.thread_id}, sonnet): ${SCENE_G_QUESTION}`);
      const thread = await pollUntil('the answer', async () => {
        const j = await jsonOrThrow(await fetch(`${BASE_URL}/api/sessions/${sessionId}/questions`), 'GET questions');
        const t = j.threads.find((x) => x.id === posted.thread_id);
        return t && t.turns.length && t.turns[0].status !== 'running' ? t : null;
      });
      const turn = thread.turns[0];
      if (turn.status !== 'done') throw new Error(`[G] the question ended ${turn.status}: ${turn.error}`);
      console.log(`[G] answer:\n${turn.answer}`);
      return thread;
    },
    (page, { cropY }) => shootCards(page, { targetPath: SCENE_G_TARGET, cardSelector: '[data-question-thread-id]', name: 'questions', themes, cropY, expectedCards: 1 }),
  );
}

/** The severity tag a suggestion's body starts with (`[must]` / `[imo]`). */
function severityOf(sg) {
  const m = /^\s*\[(must|imo|nits?)\]/i.exec(sg.body);
  return m ? m[1].toLowerCase().replace('nits', 'nit') : null;
}

const SEVERITY_RANK = { must: 0, imo: 1, nit: 2 };

/** Two suggestions of different severity on the SAME file (right side): the
 * `[must]` one if the file has it, and the most severe other severity; else
 * the two most severe. Files with a `[must]` first, then
 * `SCENE_H_PREFERRED_TARGET`. The earliest line of each severity. A file
 * with only one severity is no candidate; if no file qualifies, the first two
 * cards of the preferred file (with a warning). */
function pickSuggestionPair(suggestions) {
  const byFile = new Map();
  for (const sg of suggestions) {
    if (sg.side !== 'right' || !severityOf(sg)) continue;
    byFile.set(sg.path, [...(byFile.get(sg.path) ?? []), sg]);
  }
  const candidates = [...byFile.entries()]
    .map(([file, list]) => {
      const sevs = [...new Set(list.map(severityOf))].sort((a, b) => SEVERITY_RANK[a] - SEVERITY_RANK[b]);
      return { file, list: list.sort((a, b) => a.line - b.line), sevs };
    })
    .filter((c) => c.sevs.length >= 2)
    .sort((a, b) => (b.sevs[0] === 'must') - (a.sevs[0] === 'must') || (b.file === SCENE_H_PREFERRED_TARGET) - (a.file === SCENE_H_PREFERRED_TARGET));
  const best = candidates[0];
  if (!best) {
    // No file has two severities: settle for the preferred (else first) file's first two cards.
    const files = [...byFile.entries()].filter(([, list]) => list.length >= 2).sort((a, b) => (b[0] === SCENE_H_PREFERRED_TARGET) - (a[0] === SCENE_H_PREFERRED_TARGET));
    if (!files.length) return null;
    const [file, list] = files[0];
    console.error(`[H] WARNING: no file has two different severities; using the first two cards of ${file}`);
    return { file, picked: list.sort((a, b) => a.line - b.line).slice(0, 2) };
  }
  const picked = best.sevs.slice(0, 2).map((sev) => best.list.find((sg) => severityOf(sg) === sev)).sort((a, b) => a.line - b.line);
  return { file: best.file, picked };
}

async function sceneH(themes) {
  await runCardScene(
    'h',
    (result) => result.pair.file,
    async (sessionId) => {
      // ONE run (each is a claude call): the pair is chosen from whatever it returns.
      const body = { preset: 'review_en', model: 'sonnet' };
      const posted = await jsonOrThrow(await fetch(`${BASE_URL}/api/sessions/${sessionId}/suggestions/runs`, { method: 'POST', headers: AI_HEADERS, body: JSON.stringify(body) }), 'POST suggestions/runs');
      console.log(`[H] run ${posted.run_id} started (review_en, sonnet)`);
      const done = await pollUntil('the Suggestions run', async () => {
        const j = await jsonOrThrow(await fetch(`${BASE_URL}/api/sessions/${sessionId}/suggestions`), 'GET suggestions');
        return j.running ? null : j;
      });
      if (done.latest?.status !== 'done') throw new Error(`[H] the run ended ${done.latest?.status}: ${done.latest?.error}`);
      console.log(`[H] ${done.suggestions.length} suggestion(s), dropped ${done.latest.dropped}`);
      for (const sg of done.suggestions) console.log(`[H]   id ${sg.id} ${sg.path} ${sg.side} L${sg.line}: ${sg.body.replace(/\s+/g, ' ')}`);
      const pair = pickSuggestionPair(done.suggestions);
      if (!pair) throw new Error('[H] no file has suggestions of two different severities');
      return { ...done, pair };
    },
    async (page, { result, target, cropY }) => {
      const picked = result.pair.picked;
      console.log(`[H] shooting ${target}: ${picked.map((sg) => `L${sg.line} (${severityOf(sg)})`).join(', ')}`);
      // The other suggestion cards of the file are taken out of the layout
      // (`display: none`, so their space goes too — the same thing `isolateFile`
      // does to the other files), so the two chosen ones are all the shot is about.
      const keep = picked.map((sg) => sg.id);
      const hidden = await page.evaluate(({ target, keep }) => {
        const section = document.getElementById('file-' + encodeURIComponent(target));
        const others = Array.from(section.querySelectorAll('[data-suggestion-id]')).filter((e) => !keep.includes(Number(e.getAttribute('data-suggestion-id'))));
        others.forEach((e) => { e.style.display = 'none'; });
        return others.length;
      }, { target, keep });
      console.log(`[H] hid ${hidden} other suggestion card(s) in ${target}`);
      await page.waitForTimeout(300);
      const cardSelector = keep.map((id) => `[data-suggestion-id="${id}"]`).join(',');
      return shootCards(page, { targetPath: target, cardSelector, name: 'suggestions', themes, cropY, expectedCards: keep.length });
    },
  );
}

// ------------------------------------------------------------- scene I ---

// Scene I (docs/design.md §59 「Develop モード」) is a still of the WHOLE window in the Develop mode:
// the worktree list on the left and the Claude chat in the middle (the right rail stays closed: no
// Changes). The chat is a real one: PR #10's branch gets its Develop worktree through the API that the
// Review header's `Open in Develop` ends in for a pull request session (§59 「Develop と Review のセッションを
// 分ける」: the New worktree dialog on `#10`, then `POST /api/repos/{id}/develop` with `{ pr_number }`), and the local `claude` (Sonnet) is asked once
// to fix what scene G's question is about. Both themes are taken from that one conversation.
//
// Nothing here touches EXAMPLES_DIR or GitHub's state: the repository registered is a throwaway clone
// of EXAMPLES_DIR (`cloneExamplesForSceneI`, origin pointed back at github.com so the PR can be read
// and its head fetched), the worktrees are made under the throwaway `SERPIFF_HOME`
// (`develop_worktree_root`), and nothing is pushed. All of it goes with the scene's home and clone.
//
// What the window would show of the person recording, and how it is kept out:
// - the Claude plan's usage in the footer (§60; it is the real account's, from the chat's `claude`):
//   the footer's usage block is taken out of the layout (`display: none`) before the shot
// - the review-request chip (§34; the count is the real GitHub account's): `/api/review-requests` is
//   refused in the browser, so the chip has no count and is not drawn (as when GitHub cannot be read)
// - the repository heading's owner avatar (`github.com/<owner>.png`): refused in the browser, so the
//   heading shows its fallback `RepoIcon` (as when offline)
// The shot fails if any of the three is still there. The chat's reply language is pinned too
// (`SCENE_I_CLAUDE_SETTINGS`), and the shot fails on Japanese or Chinese text in the chat.
const SCENE_I_PR = 10;
const SCENE_I_BRANCH = 'readme-demo';
// Two more worktrees, new branches off `origin/main` with no commits, so the list shows that more than
// one can be made. Created before the PR's, so all three exist by the time the page opens.
const SCENE_I_OTHER_WORKTREES = ['shout-tests', 'usage-docs'];
const SCENE_I_PROMPT =
  'While reviewing PR #10 I noticed that `Farewell` in internal/greet/greet.go repeats what `Bye` does and drops its trailing period. ' +
  'Make `Farewell` reuse `Bye` with the title-cased name. Only edit that file and don\'t run any commands. Keep the reply short.';
const SCENE_I_VIEWPORT = { width: 1280, height: 800 };
// Edits are allowed without asking (`acceptEdits`, §47 「モード」), so the take never stops on a
// permission card; anything else (a command) would, and the scene fails on it instead of waiting.
const SCENE_I_MODE = 'acceptEdits';
// Claude Code reads the recorder's own `~/.claude/settings.json`, whose `language` (a reply language)
// wins over "Reply in English" in the prompt. A project's `.claude/settings.local.json` takes
// precedence over the user's settings, so the worktree gets one that sets English back (and the
// clone's `info/exclude` keeps it out of `git status`). Nothing else of the recorder's setup is changed.
const SCENE_I_CLAUDE_SETTINGS = { language: 'english' };

/** Same idea as `cloneExamplesForSceneF`: a local `git clone` of EXAMPLES_DIR with `origin` pointed
 * back at github.com (`register_repo` wants a GitHub origin). The clone's own row in the Develop list
 * (§59 「既定ブランチの行」) is named after the branch it has checked out (hence `--branch main`) and
 * shows the clone's directory name under it (hence `serpiff-examples`, in a directory of its own). */
function cloneExamplesForSceneI() {
  const dir = path.join(RUN_TMP_ROOT, 'develop-src', 'serpiff-examples');
  fs.rmSync(dir, { recursive: true, force: true });
  execFileSync('git', ['clone', '--quiet', '--branch', 'main', EXAMPLES_DIR, dir]);
  const githubOrigin = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: EXAMPLES_DIR, encoding: 'utf8' }).trim();
  execFileSync('git', ['remote', 'set-url', 'origin', githubOrigin], { cwd: dir, stdio: 'ignore' });
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '\n.claude/settings.local.json\n');
  return dir;
}

async function createDevelopWorktree(repoId, body) {
  const res = await api(`${BASE_URL}/api/repos/${repoId}/develop`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const session = await jsonOrThrow(res, `POST develop ${JSON.stringify(body)}`);
  for (const note of session.notes ?? []) console.log(`[I] note: ${typeof note === 'string' ? note : JSON.stringify(note)}`);
  return session;
}

/** The one conversation: `POST .../claude/start` (§65), then `GET /api/develop/status` until the
 * chat's `claude` is no longer busy. A permission request fails the scene (nobody would answer it). */
async function runSceneIChat(sessionId) {
  const body = { text: SCENE_I_PROMPT, model: 'sonnet', mode: SCENE_I_MODE, effort: 'low' };
  const started = await jsonOrThrow(await api(`${BASE_URL}/api/sessions/${sessionId}/claude/start`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), 'POST claude/start');
  console.log(`[I] chat started (${started.model}, ${started.permission_mode})`);
  await pollUntil('the chat', async () => {
    const list = await jsonOrThrow(await api(`${BASE_URL}/api/develop/status`), 'GET develop/status');
    const chat = list.find((c) => c.session_id === sessionId);
    if (chat?.claude === 'permission') throw new Error('[I] the chat stopped on a permission request — the prompt asked for something the mode does not allow');
    if (chat?.claude === null) throw new Error('[I] the chat\'s claude process exited');
    return chat && (chat.claude === 'idle' || chat.claude === 'done') ? chat : null;
  });
}

/** What the take is about, checked on disk before any page opens: `Farewell` now calls `Bye`. */
function checkSceneIEdit(worktreePath) {
  const diff = execFileSync('git', ['diff', '--', 'internal/greet/greet.go'], { cwd: worktreePath, encoding: 'utf8' });
  console.log(`[I] the worktree's diff:\n${diff}`);
  if (!/^\+.*\bBye\(/m.test(diff)) throw new Error('[I] the chat did not make Farewell call Bye (see the diff above)');
}

async function sceneI(themes) {
  // The worktrees go inside the throwaway home (a JSON string is a valid TOML basic string).
  const home = freshHome('i', (h) => `develop_worktree_root = ${JSON.stringify(path.join(h, 'workspaces'))}\n`);
  activeHome = home;
  const repoDir = cloneExamplesForSceneI();
  activeSceneIRepoDir = repoDir;
  try {
    const server = await startServer(home, { token: crypto.randomBytes(32).toString('hex') });
    try {
      const repo = await registerRepo(repoDir);
      for (const name of SCENE_I_OTHER_WORKTREES) await createDevelopWorktree(repo.id, { name, branch: name, base_ref: 'origin/main' });
      const session = await createDevelopWorktree(repo.id, { pr_number: SCENE_I_PR });
      if (session.branch_pr?.number !== SCENE_I_PR) throw new Error(`[I] the worktree made from PR #${SCENE_I_PR} has no PR badge: ${JSON.stringify(session.branch_pr)}`);
      console.log(`[I] worktree ${session.worktree_path} (session ${session.id})`);
      fs.mkdirSync(path.join(session.worktree_path, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(session.worktree_path, '.claude', 'settings.local.json'), JSON.stringify(SCENE_I_CLAUDE_SETTINGS, null, 2) + '\n');
      await runSceneIChat(session.id);
      checkSceneIEdit(session.worktree_path);

      const browser = await chromium.launch();
      try {
        const ctx = await browser.newContext({ viewport: SCENE_I_VIEWPORT, colorScheme: 'light' });
        await ctx.route(/^https:\/\/github\.com\//, (route) => route.abort());
        await ctx.route(/\/api\/review-requests(\?|$)/, (route) => route.abort());
        const page = await ctx.newPage();
        await page.goto(`${BASE_URL}/?token=${activeToken}`);
        await page.getByRole('button', { name: 'Develop mode' }).click();
        const row = page.locator('nav [data-row-key]').filter({ hasText: SCENE_I_BRANCH });
        await row.click();
        const edit = page.locator('[data-chat-tool]').filter({ has: page.locator('[class*="_toolName_"]', { hasText: /^Edit$/ }) }).first();
        // Left closed: its input and result carry the worktree's long temporary path. The answer says what changed.
        await edit.waitFor({ timeout: 30000 });
        // The row's hover buttons (`…`) would stay in shot under the pointer: move it to the list's empty
        // lower part (below the four rows), where nothing reacts to it.
        await page.mouse.move(130, SCENE_I_VIEWPORT.height - 160);
        // The answer's bubble comes after the tool rows; let the replay and the fonts settle.
        await page.waitForTimeout(2000);
        const hidden = await page.evaluate(() => {
          const usage = document.querySelector('[class*="_usage_"]');
          if (usage) usage.style.display = 'none';
          return usage !== null;
        });
        if (!hidden) throw new Error('[I] the footer\'s usage block was not found — the shot could show the plan\'s usage');
        const staged = [];
        for (const theme of themes) {
          await page.emulateMedia({ colorScheme: theme });
          await page.waitForTimeout(400);
          const check = await page.evaluate((branch) => {
            const rows = Array.from(document.querySelectorAll('nav [data-row-key]'));
            const usage = document.querySelector('[class*="_usage_"]');
            return {
              rows: rows.length,
              selected: rows.find((r) => r.getAttribute('aria-current') === 'true')?.textContent ?? null,
              avatar: Array.from(document.querySelectorAll('img[src^="https://github.com/"]')).some((i) => i.getBoundingClientRect().width > 0),
              usageShown: usage !== null && usage.getBoundingClientRect().width > 0,
              reviewChip: document.querySelector('[aria-haspopup="dialog"][class*="_chip_"]') !== null,
              edits: Array.from(document.querySelectorAll('[data-chat-tool] [class*="_toolName_"]')).filter((t) => t.textContent === 'Edit').length,
              cjk: (document.querySelector('main')?.textContent ?? '').match(/.{0,30}[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}].{0,30}/u)?.[0] ?? null,
              branch,
            };
          }, SCENE_I_BRANCH);
          console.log(`[I-${theme}] ${JSON.stringify(check)}`);
          if (check.rows < 1 + SCENE_I_OTHER_WORKTREES.length + 1) throw new Error(`[I-${theme}] expected the clone's row and ${SCENE_I_OTHER_WORKTREES.length + 1} worktrees in the list, found ${check.rows} row(s)`);
          if (!check.selected?.includes(SCENE_I_BRANCH)) throw new Error(`[I-${theme}] the selected row is not ${SCENE_I_BRANCH}: ${check.selected}`);
          if (check.avatar) throw new Error(`[I-${theme}] a GitHub avatar is drawn`);
          if (check.usageShown) throw new Error(`[I-${theme}] the plan's usage is drawn`);
          if (check.reviewChip) throw new Error(`[I-${theme}] the review-request chip is drawn`);
          if (check.edits < 1) throw new Error(`[I-${theme}] the chat shows no Edit`);
          if (check.cjk) throw new Error(`[I-${theme}] the chat has Japanese/Chinese text (the README is English): ${check.cjk}`);
          const tmp = path.join(RUN_TMP_ROOT, `develop-${theme}.png`);
          await page.screenshot({ path: tmp });
          staged.push({ tmp, dest: path.join(OUT_DIR, `develop-${theme}.png`) });
        }
        for (const { tmp, dest } of staged) {
          moveFile(tmp, dest);
          console.log(`[develop] ${dest}`);
        }
      } finally {
        await browser.close();
      }
    } finally {
      await stopServer(server);
    }
  } finally {
    teardownHome(home, repoDir);
    rmSyncReported(path.dirname(repoDir), 'scene i examples clone');
    activeSceneIRepoDir = null;
    activeHome = null;
  }
}

// -------------------------------------------------------------- main -----

const SCENE_ARGS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'all'];
const THEME_ARGS = ['light', 'dark', 'both'];
const USAGE = 'Usage: node record.mjs [a|b|c|d|e|f|g|h|i|all] [light|dark|both] [--examples-dir=<path>]';

async function main() {
  const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const which = positional[0] || 'all';
  const themeArg = positional[1] || 'both';
  if (!SCENE_ARGS.includes(which)) {
    console.error(`Unknown scene "${which}". ${USAGE}`);
    process.exit(1);
  }
  if (!THEME_ARGS.includes(themeArg)) {
    console.error(`Unknown theme "${themeArg}". ${USAGE}`);
    process.exit(1);
  }
  const themes = themeArg === 'both' ? ['light', 'dark'] : [themeArg];
  for (const theme of themes) {
    if (which === 'a' || which === 'all') await sceneA(theme);
    if (which === 'b' || which === 'all') await sceneB(theme);
    if (which === 'c' || which === 'all') await sceneC(theme);
    if (which === 'd' || which === 'all') await sceneD(theme);
    if (which === 'e' || which === 'all') await sceneE(theme);
    if (which === 'f' || which === 'all') await sceneF(theme);
  }
  // G and H ask the real `claude` once and shoot every theme from that answer.
  if (which === 'g' || which === 'all') await sceneG(themes);
  if (which === 'h' || which === 'all') await sceneH(themes);
  // I asks the real `claude` once too (one conversation for every theme).
  if (which === 'i' || which === 'all') await sceneI(themes);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => {
    rmSyncReported(RUN_TMP_ROOT, 'temp root');
  });
