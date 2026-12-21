// Remote access from a phone (docs/design.md §91): what the page can tell about itself, and the small
// pure helpers of the pairing screen. The server enforces the security (the outward listener's own
// router, the Host check, the device token); everything here is only for what is shown.

import type { PairingCodeState, TailscaleStatus } from '../api/remote';

/** The page is the phone's: opened through `tailscale serve`, so its host is `<Mac>.<tailnet>.ts.net`.
 * Read from `location` on each call (cheap), so a test can stub it; the answer never changes within a
 * page's life. The desktop UI (the app window, `serpiffd serve` on 127.0.0.1) is never `.ts.net`. */
export function isRemoteMode(hostname?: string): boolean {
  if (hostname === undefined) {
    if (remoteModeOverride !== undefined) return remoteModeOverride;
    hostname = typeof location === 'undefined' ? undefined : location.hostname;
  }
  if (hostname === undefined) return false;
  return hostname.toLowerCase().replace(/\.$/, '').endsWith('.ts.net');
}

let remoteModeOverride: boolean | undefined;

/** Stories only (Storybook is served from localhost, never `.ts.net`): makes {@link isRemoteMode} answer `value`; `undefined` puts it back. Only a call with no argument is affected. Returns the way back (to what it was). */
export function overrideRemoteModeForStory(value: boolean | undefined): () => void {
  const before = remoteModeOverride;
  remoteModeOverride = value;
  return () => {
    remoteModeOverride = before;
  };
}

// -- 「端末を追加」 and tailscale serve (docs/design.md §91, Issue #1678) ------------------------------

/** Whether `Add a device` may be pressed (on top of "accept connections" being on): `allowed`, `blocked` (`needsServe`: the reason is that
 * nothing is serving, so the dialog says to run it first; the other states say why on the Tailscale row), or `checking` (the first read). */
export interface AddDeviceGate {
  kind: 'allowed' | 'blocked' | 'checking';
  needsServe: boolean;
}

/** The port in the saved Tailscale URL when it is not 443 (the state only looks at 443; a serve by hand on another port is let in by the
 * Host check). `null` for none, for 443 and for a URL that does not parse. */
function savedUrlPort(url: string | null | undefined): string | null {
  if (url === null || url === undefined) return null;
  try {
    const port = new URL(url).port;
    return port === '' ? null : port;
  } catch {
    return null;
  }
}

/** `status`: the Tailscale query (`data` is the last good read, kept while it is read again and after a failed read; `isFetched`: a read
 * has ended, either way, so it stays true when a first failed read is read again, which puts the query back to pending). `savedUrl`: the
 * saved one, not a draft in the field. */
export function addDeviceGate(status: { data: TailscaleStatus | undefined; isFetched: boolean }, savedUrl: string | null | undefined): AddDeviceGate {
  const allowed: AddDeviceGate = { kind: 'allowed', needsServe: false };
  const blocked = (needsServe: boolean): AddDeviceGate => ({ kind: 'blocked', needsServe });
  if (status.data === undefined) return status.isFetched ? allowed : { kind: 'checking', needsServe: false };
  switch (status.data.state) {
    case 'serving':
    case 'not_found':
    case 'error':
      return allowed;
    case 'off':
      return savedUrlPort(savedUrl) !== null ? allowed : blocked(true);
    case 'conflict':
      return savedUrlPort(savedUrl) !== null ? allowed : blocked(false);
    case 'not_running':
    case 'no_https':
    case 'funnel':
      return blocked(false);
  }
}

// -- the pairing screen --------------------------------------------------------------------------

/** The name the device is registered under, from the platform in the user agent (the server keeps 64 characters
 * and `Phone` for an empty one). The user can change it on the screen. */
export function defaultDeviceName(ua: string = navigator.userAgent): string {
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  // iPadOS Safari answers as a Mac.
  if (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) return 'iPad';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Linux|X11/.test(ua)) return 'Linux';
  return 'Phone';
}

/** The code as the server reads it (`remote.rs`'s `redeem_code`): spaces and `-` dropped, upper case. */
export function normalizePairingCode(input: string): string {
  return input.replace(/[\s-]/g, '').toUpperCase();
}

/** The code is 8 characters (docs/design.md §91). Only the length is checked here; the server knows the rest. */
export const PAIRING_CODE_LENGTH = 8;

/** The code in `#code=XXXX` (the QR's `<url>/pair#code=<code>`), normalized; `null` when there is none. The fragment
 * is parsed as a query string, so another key beside it does no harm. */
export function parsePairingFragment(hash: string): string | null {
  const raw = new URLSearchParams(hash.replace(/^#/, '')).get('code');
  if (raw === null) return null;
  const code = normalizePairingCode(raw);
  return code === '' ? null : code;
}

let capturedPairingCode: string | null = null;

/** Reads `#code=…` off the address once, at startup (`main.tsx`, like `captureTokenFromUrl`), and removes the fragment
 * from the address and the history, so a reload or a screenshot of the address bar does not carry it. Done outside React
 * on purpose: an initializer that strips the fragment would find nothing the second time StrictMode runs it. */
export function capturePairingCodeFromUrl(): void {
  const code = parsePairingFragment(location.hash);
  if (code === null) return;
  capturedPairingCode = code;
  history.replaceState(history.state, '', location.pathname + location.search);
}

/** Forgets the captured code (it was used: a later pairing screen must not offer it again). */
export function clearCapturedPairingCode(): void {
  capturedPairingCode = null;
}

/** The code {@link capturePairingCodeFromUrl} found, if any. */
export function getCapturedPairingCode(): string | null {
  return capturedPairingCode;
}

/** Groups a code for reading aloud / typing from a screen: `ABCD EFGH`. */
export function formatPairingCode(code: string): string {
  return code.length === PAIRING_CODE_LENGTH ? `${code.slice(0, 4)} ${code.slice(4)}` : code;
}

/** What went wrong with a pairing request, in terms the screen words. `forbidden` is a 403 that is not the
 * consent's: the request did not come through `tailscale serve` (no `Tailscale-User-Login`, docs/design.md §91). */
export type PairingFailure = 'invalid_code' | 'consent_required' | 'forbidden' | 'network' | 'other';

export function pairingFailure(error: { status: number; code?: string }): PairingFailure {
  if (error.code === 'invalid_pairing_code') return 'invalid_code';
  if (error.code === 'consent_required') return 'consent_required';
  if (error.status === 403) return 'forbidden';
  if (error.status === 0) return 'network';
  return 'other';
}

/** An answer of the outward listener for a route it does not serve (docs/design.md §91 「返す API」): the desktop
 * UI asks for some things the phone cannot have, and treats this as "not there" without a message. */
export function isRemoteForbidden(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'remote_forbidden';
}

export type RemoteMethod = 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE';

/** The allowlist of the outward listener: what `remote_router()` (`crates/server/src/routes/mod.rs`) and `POST /api/remote/pair` (`remote.rs`)
 * serve (docs/design.md §91 「返す API」, §94, §96), as (method, pattern) pairs. `{x}` is one segment, `{*x}` one or more. A route missing here is
 * blocked even if the server would serve it; a route here that the server does not serve gets the server's own 403. The two are kept equal by
 * `remoteAllowlist.server.test.ts`, which reads the Rust source. Everything else under `/api/` is blocked. */
export const REMOTE_ALLOWED: readonly (readonly [RemoteMethod, string])[] = [
  ['GET', '/api/sessions'],
  // A PR session only (§93; the server's `create_remote` refuses the rest with 400).
  ['POST', '/api/sessions'],
  // A pull request's preview (§93), a GitHub read only.
  ['GET', '/api/repos/{id}/pulls/{number}'],
  // The PR search page (§93, Issue #1455): the default lists, the search, and the label and user candidates. GitHub reads only.
  ['GET', '/api/repos/{id}/pulls'],
  ['GET', '/api/repos/{id}/pulls/search'],
  ['GET', '/api/repos/{id}/labels'],
  ['GET', '/api/repos/{id}/users'],
  ['GET', '/api/sessions/{id}'],
  ['GET', '/api/sessions/{id}/files'],
  ['GET', '/api/sessions/{id}/progress'],
  ['GET', '/api/sessions/{id}/diff/{*path}'],
  ['GET', '/api/sessions/{id}/rendered/{*path}'],
  ['GET', '/api/sessions/{id}/since-viewed/{*path}'],
  ['GET', '/api/sessions/{id}/blob/{side}/{*path}'],
  ['GET', '/api/sessions/{id}/diffs'],
  ['GET', '/api/sessions/{id}/commits'],
  ['GET', '/api/sessions/{id}/commits/{sha}/files'],
  ['GET', '/api/sessions/{id}/commits/{sha}/diff/{*path}'],
  ['GET', '/api/sessions/{id}/commits/{sha}/rendered/{*path}'],
  ['GET', '/api/sessions/{id}/commits/{sha}/blob/{side}/{*path}'],
  ['GET', '/api/sessions/{id}/commits/{sha}/diffs'],
  ['PUT', '/api/sessions/{id}/state/{*path}'],
  ['POST', '/api/sessions/{id}/refresh'],
  ['GET', '/api/sessions/{id}/events'],
  ['GET', '/api/sessions/{id}/review'],
  ['POST', '/api/sessions/{id}/review'],
  ['GET', '/api/sessions/{id}/comments'],
  ['POST', '/api/sessions/{id}/comments'],
  ['PATCH', '/api/sessions/{id}/comments/{comment_id}'],
  ['GET', '/api/sessions/{id}/threads'],
  ['POST', '/api/sessions/{id}/threads/{thread_id}/replies'],
  ['PUT', '/api/sessions/{id}/threads/{thread_id}/resolved'],
  ['PATCH', '/api/sessions/{id}/threads/{thread_id}/comments/{comment_id}'],
  ['GET', '/api/sessions/{id}/conversation'],
  ['POST', '/api/sessions/{id}/conversation/comments'],
  ['PATCH', '/api/sessions/{id}/conversation/comments/{comment_id}'],
  ['PATCH', '/api/sessions/{id}/conversation/reviews/{review_id}'],
  ['GET', '/api/sessions/{id}/checks'],
  ['GET', '/api/sessions/{id}/checks/annotations'],
  ['GET', '/api/sessions/{id}/checks/runs/{check_run_id}'],
  ['GET', '/api/sessions/{id}/checks/jobs/{job_id}/log'],
  ['GET', '/api/sessions/{id}/details'],
  ['GET', '/api/sessions/{id}/stack'],
  ['GET', '/api/sessions/{id}/reviewers'],
  // The language server and the source it reads (§96). Installing and updating one (`/api/lsp/{lang}/install-plan` etc.) stays on the Mac.
  ['GET', '/api/sessions/{id}/call-marks'],
  ['GET', '/api/sessions/{id}/lsp/status'],
  ['GET', '/api/sessions/{id}/lsp/hover'],
  ['GET', '/api/sessions/{id}/lsp/definition'],
  ['GET', '/api/sessions/{id}/lsp/implementation'],
  ['GET', '/api/sessions/{id}/lsp/calls'],
  ['GET', '/api/sessions/{id}/lsp/callers'],
  ['GET', '/api/sessions/{id}/lsp/usages'],
  ['POST', '/api/sessions/{id}/lsp/trust'],
  ['GET', '/api/sessions/{id}/source/{*path}'],
  ['GET', '/api/sessions/{id}/token-kind'],
  // Not called from the web over remote access (the recheck reads setup first); served to match the session's retry below.
  ['POST', '/api/lsp/{lang}/retry'],
  ['POST', '/api/sessions/{id}/lsp/{lang}/retry'],
  ['GET', '/api/emojis'],
  ['GET', '/api/features'],
  ['GET', '/api/settings'],
  ['GET', '/api/language'],
  ['GET', '/api/consent'],
  ['GET', '/api/review-requests'],
  ['GET', '/api/repos'],
  // Develop from the phone (§98): the server answers 403 `remote_forbidden` for a session that is not a Develop one.
  ['GET', '/api/develop/status'],
  ['GET', '/api/sessions/{id}/claude'],
  ['GET', '/api/sessions/{id}/claude/sessions'],
  ['POST', '/api/sessions/{id}/worktree-changes'],
  ['GET', '/api/sessions/{id}/worktree-changes/{base}/{tree}/files'],
  ['GET', '/api/sessions/{id}/worktree-changes/{base}/{tree}/tree-files'],
  ['GET', '/api/sessions/{id}/worktree-changes/{base}/{tree}/diff/{*path}'],
  ['GET', '/api/sessions/{id}/worktree-changes/{base}/{tree}/rendered/{*path}'],
  ['GET', '/api/sessions/{id}/worktree-changes/{base}/{tree}/blob/{side}/{*path}'],
  ['GET', '/api/sessions/{id}/worktree-changes/{base}/{tree}/diffs'],
  ['POST', '/api/remote/pair'],
  // This device's own Web Push subscription (§97): the phone's "Notifications…" sheet.
  ['GET', '/api/remote/push'],
  ['PUT', '/api/remote/push'],
  ['DELETE', '/api/remote/push'],
  ['POST', '/api/remote/push/test'],
];

export function patternToRegExp(pattern: string): RegExp {
  const body = pattern
    .split('/')
    // `{number}` (a pull request's) takes digits only, as the server's `u64` extractor does (anything else is its 400; the web never sends one).
    .map((seg) => (/^\{\*.+\}$/.test(seg) ? '.+' : seg === '{number}' ? '\\d+' : /^\{.+\}$/.test(seg) ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return new RegExp(`^${body}$`);
}

/** Routes `remote_router()` registers to `remote::forbidden` on purpose, which a pattern above would otherwise take. Checked before
 * {@link REMOTE_ALLOWED}. None now: `pulls/search` was one until the PR search page (§93, Issue #1455) made it served. */
export const REMOTE_FORBIDDEN: readonly string[] = [];

const COMPILED_FORBIDDEN = REMOTE_FORBIDDEN.map(patternToRegExp);

const COMPILED_ALLOWED = REMOTE_ALLOWED.map(([method, pattern]) => [method, patternToRegExp(pattern)] as const);

/** Whether the outward listener would refuse this request with 403 `remote_forbidden` (see {@link REMOTE_ALLOWED}), so that `request()` fails it
 * at once in remote mode instead of sending it. The query string is ignored. Paths outside `/api/` (static files) are never blocked.
 * `GET` routes also answer `HEAD`, as axum's do. */
export function isRemoteBlockedPath(path: string, method = 'GET'): boolean {
  const pathname = path.replace(/[?#].*$/, '');
  if (!pathname.startsWith('/api/')) return false;
  if (COMPILED_FORBIDDEN.some((re) => re.test(pathname))) return true;
  const m = method.toUpperCase();
  return !COMPILED_ALLOWED.some(([allowed, re]) => (allowed === m || (allowed === 'GET' && m === 'HEAD')) && re.test(pathname));
}

/** What the dialog does with the answer for the code on show (docs/design.md §91 「ペアリングのコードの状態」). */
export type PairingVerdict = { kind: 'wait' } | { kind: 'added'; name: string } | { kind: 'unusable' };

/** Used with a device: closed as added. Active, or used while the device is still being saved: waits. None, or another code (made in another window): unusable. */
export function pairingVerdict(shownCode: string, answer: PairingCodeState): PairingVerdict {
  if (answer.state === 'none' || answer.code !== shownCode) return { kind: 'unusable' };
  if (answer.state === 'used' && answer.device !== null) return { kind: 'added', name: answer.device.name };
  return { kind: 'wait' };
}
