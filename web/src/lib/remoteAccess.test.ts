import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TailscaleState, TailscaleStatus } from '../api/remote';
import {
  addDeviceGate,
  defaultDeviceName,
  formatPairingCode,
  isRemoteBlockedPath,
  isRemoteForbidden,
  isRemoteMode,
  normalizePairingCode,
  pairingVerdict,
  overrideRemoteModeForStory,
  pairingFailure,
  parsePairingFragment,
} from './remoteAccess';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36';

function stubNavigator(userAgent: string, extra: { maxTouchPoints?: number; standalone?: boolean; displayStandalone?: boolean } = {}) {
  vi.stubGlobal('navigator', { userAgent, maxTouchPoints: extra.maxTouchPoints ?? 0, standalone: extra.standalone });
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(display-mode: standalone)' && extra.displayStandalone === true }));
}

afterEach(() => vi.unstubAllGlobals());

describe('isRemoteMode', () => {
  it('is true for a .ts.net host, whatever the case or a trailing dot', () => {
    expect(isRemoteMode('my-mac.tail1234.ts.net')).toBe(true);
    expect(isRemoteMode('My-Mac.Tail1234.TS.NET')).toBe(true);
    expect(isRemoteMode('my-mac.tail1234.ts.net.')).toBe(true);
  });

  it('is false for the Mac\'s own page and for look-alikes', () => {
    expect(isRemoteMode('127.0.0.1')).toBe(false);
    expect(isRemoteMode('localhost')).toBe(false);
    expect(isRemoteMode('ts.net.example.com')).toBe(false);
    expect(isRemoteMode('evilts.net')).toBe(false);
  });

  it('reads location.hostname by default, and is false with no location', () => {
    expect(isRemoteMode()).toBe(false);
    vi.stubGlobal('location', { hostname: 'a.b.ts.net' });
    expect(isRemoteMode()).toBe(true);
  });
});

describe('defaultDeviceName', () => {
  it('names the platform, with Phone as the fallback', () => {
    stubNavigator(MAC, { maxTouchPoints: 5 });
    expect(defaultDeviceName(IPHONE)).toBe('iPhone');
    expect(defaultDeviceName(ANDROID)).toBe('Android');
    expect(defaultDeviceName(MAC)).toBe('iPad');
    expect(defaultDeviceName('something else')).toBe('Phone');
  });
});

describe('pairing code', () => {
  it('normalizes like the server: upper case, no spaces or dashes', () => {
    expect(normalizePairingCode('abcd-efgh')).toBe('ABCDEFGH');
    expect(normalizePairingCode(' ab cd\tef-gh ')).toBe('ABCDEFGH');
  });

  it('reads the code of #code=… and ignores the rest', () => {
    expect(parsePairingFragment('#code=ABCD2345')).toBe('ABCD2345');
    expect(parsePairingFragment('#x=1&code=abcd-2345')).toBe('ABCD2345');
    expect(parsePairingFragment('code=ABCD2345')).toBe('ABCD2345');
    expect(parsePairingFragment('')).toBeNull();
    expect(parsePairingFragment('#code=')).toBeNull();
    expect(parsePairingFragment('#other=1')).toBeNull();
  });

  it('groups the code for reading', () => {
    expect(formatPairingCode('ABCD2345')).toBe('ABCD 2345');
    expect(formatPairingCode('ABC')).toBe('ABC');
  });
});

describe('pairingFailure', () => {
  it('sorts the answers the pairing screen words', () => {
    expect(pairingFailure({ status: 400, code: 'invalid_pairing_code' })).toBe('invalid_code');
    expect(pairingFailure({ status: 403, code: 'consent_required' })).toBe('consent_required');
    expect(pairingFailure({ status: 403 })).toBe('forbidden');
    expect(pairingFailure({ status: 0 })).toBe('network');
    expect(pairingFailure({ status: 500 })).toBe('other');
  });
});

describe('trimmed repositories', () => {
  it('are filled out to a whole RepoRecord', async () => {
    const { fillRemoteRepo } = await import('./remoteRepos');
    const r = fillRemoteRepo({ id: 3, develop_position: null, owner: 'o', name: 'r', created_at: '2026-01-01T00:00:00Z', clone_missing: false, clone_branch: 'main', clone_session_id: 7 });
    expect(r).toMatchObject({ id: 3, owner: 'o', name: 'r', path: '', setup_script: null, clone_missing: false, clone_branch: 'main', clone_session_id: 7 });
  });
});

describe('isRemoteBlockedPath: the server\'s allowlist', () => {
  it('lets each allowed route through, with its method', () => {
    const allowed: [string, string][] = [
      ['GET', '/api/sessions'], ['GET', '/api/sessions/3'], ['GET', '/api/sessions/3/files'], ['GET', '/api/sessions/3/progress'],
      ['GET', '/api/sessions/3/diff/src/a/b.ts'], ['GET', '/api/sessions/3/rendered/README.md'], ['GET', '/api/sessions/3/since-viewed/a.ts'],
      ['GET', '/api/sessions/3/blob/new/src/a.ts'], ['GET', '/api/sessions/3/diffs'], ['GET', '/api/sessions/3/commits'],
      ['GET', '/api/sessions/3/commits/abc/files'], ['GET', '/api/sessions/3/commits/abc/diff/a.ts'], ['GET', '/api/sessions/3/commits/abc/rendered/a.md'],
      ['GET', '/api/sessions/3/commits/abc/blob/old/a.ts'], ['GET', '/api/sessions/3/commits/abc/diffs'],
      ['PUT', '/api/sessions/3/state/src/a.ts'], ['POST', '/api/sessions/3/refresh'], ['GET', '/api/sessions/3/events'],
      ['GET', '/api/sessions/3/review'], ['POST', '/api/sessions/3/review'], ['GET', '/api/sessions/3/comments'], ['POST', '/api/sessions/3/comments'],
      ['PATCH', '/api/sessions/3/comments/9'], ['GET', '/api/sessions/3/threads'], ['POST', '/api/sessions/3/threads/t/replies'],
      ['PUT', '/api/sessions/3/threads/t/resolved'], ['PATCH', '/api/sessions/3/threads/t/comments/9'], ['GET', '/api/sessions/3/conversation'],
      ['POST', '/api/sessions/3/conversation/comments'], ['PATCH', '/api/sessions/3/conversation/comments/9'], ['PATCH', '/api/sessions/3/conversation/reviews/9'],
      ['GET', '/api/sessions/3/checks'], ['GET', '/api/sessions/3/checks/annotations'], ['GET', '/api/sessions/3/checks/runs/5'],
      ['GET', '/api/sessions/3/checks/jobs/5/log'], ['GET', '/api/sessions/3/details'], ['GET', '/api/sessions/3/stack'], ['GET', '/api/sessions/3/reviewers'],
      ['GET', '/api/emojis'], ['GET', '/api/settings'], ['GET', '/api/language'], ['GET', '/api/consent'],
      ['GET', '/api/review-requests'], ['GET', '/api/repos'], ['POST', '/api/remote/pair'],
      ['GET', '/api/sessions/3/lsp/status'], ['GET', '/api/sessions/3/lsp/implementation'], ['POST', '/api/sessions/3/lsp/trust'],
      ['POST', '/api/sessions/3/lsp/go/retry'], ['POST', '/api/lsp/go/retry'], ['GET', '/api/sessions/3/source/src/a.ts'],
    ];
    for (const [m, p] of allowed) expect(isRemoteBlockedPath(p, m), `${m} ${p}`).toBe(false);
  });

  it('ignores the query string, and serves HEAD where GET is', () => {
    expect(isRemoteBlockedPath('/api/review-requests?refresh=1')).toBe(false);
    expect(isRemoteBlockedPath('/api/sessions/3?open=1')).toBe(false);
    expect(isRemoteBlockedPath('/api/sessions/3/lsp/status?commit=a')).toBe(false);
    expect(isRemoteBlockedPath('/api/sessions/3/files', 'HEAD')).toBe(false);
    expect(isRemoteBlockedPath('/api/sessions/3/comments', 'HEAD')).toBe(false);
    expect(isRemoteBlockedPath('/api/sessions/3/refresh', 'HEAD')).toBe(true);
  });

  it('blocks a wrong method on an allowed path', () => {
    expect(isRemoteBlockedPath('/api/settings', 'PUT')).toBe(true);
    expect(isRemoteBlockedPath('/api/sessions', 'DELETE')).toBe(true);
    expect(isRemoteBlockedPath('/api/lsp/go/install', 'POST')).toBe(true);
    expect(isRemoteBlockedPath('/api/lsp/go/update', 'POST')).toBe(true);
    expect(isRemoteBlockedPath('/api/repos', 'POST')).toBe(true);
    expect(isRemoteBlockedPath('/api/review-requests', 'POST')).toBe(true);
    expect(isRemoteBlockedPath('/api/sessions/3', 'DELETE')).toBe(true);
    expect(isRemoteBlockedPath('/api/sessions/3/details', 'PATCH')).toBe(true);
    expect(isRemoteBlockedPath('/api/sessions/3/reviewers', 'POST')).toBe(true);
    expect(isRemoteBlockedPath('/api/sessions/3/reviewers', 'DELETE')).toBe(true);
    expect(isRemoteBlockedPath('/api/sessions/3/comments/9', 'DELETE')).toBe(true);
    expect(isRemoteBlockedPath('/api/sessions/3/threads/t/comments/9', 'DELETE')).toBe(true);
    expect(isRemoteBlockedPath('/api/sessions/3/conversation/comments/9', 'DELETE')).toBe(true);
    expect(isRemoteBlockedPath('/api/remote/pair', 'GET')).toBe(true);
  });

  it('blocks everything else under /api/, and nothing outside it', () => {
    for (const p of ['/api/review-requests/seen', '/api/review-requests/dismissed', '/api/repos/3/settings', '/api/remote/settings', '/api/remote/devices', '/api/anything', '/api/sessions/3/merge', '/api/sessions/3/unknown']) {
      expect(isRemoteBlockedPath(p, 'GET'), p).toBe(true);
    }
    for (const p of ['/api/sessions/', '/api/sessions/3/', '/api/sessions/3/rendered/']) expect(isRemoteBlockedPath(p, 'GET'), p).toBe(true);
    expect(isRemoteBlockedPath('/api', 'GET')).toBe(false);
    for (const p of ['/', '/assets/index.js', '/pair', '/manifest.webmanifest']) expect(isRemoteBlockedPath(p), p).toBe(false);
  });
});

describe('overrideRemoteModeForStory', () => {
  it('affects only a call with no hostname, and puts back what it found', () => {
    const outer = overrideRemoteModeForStory(true);
    expect(isRemoteMode()).toBe(true);
    expect(isRemoteMode('localhost')).toBe(false);
    const inner = overrideRemoteModeForStory(false);
    expect(isRemoteMode()).toBe(false);
    inner();
    expect(isRemoteMode()).toBe(true);
    outer();
    expect(isRemoteMode()).toBe(false);
  });
});

describe('the pull request preview and search', () => {
  it('is served for GET with a plain number only', () => {
    expect(isRemoteBlockedPath('/api/repos/3/pulls/12')).toBe(false);
    expect(isRemoteBlockedPath('/api/repos/3/pulls/12', 'POST')).toBe(true);
    for (const p of ['/api/repos/3/pulls/12/files', '/api/repos/3/pulls/abc', '/api/repos/3/branches']) {
      expect(isRemoteBlockedPath(p), p).toBe(true);
    }
  });

  it('serves the four reads of the search page (GET only)', () => {
    for (const p of [
      '/api/repos/3/pulls',
      '/api/repos/3/pulls/search?q=is%3Aopen%20author%3A%40me',
      '/api/repos/3/labels?query=bug',
      '/api/repos/3/users?role=author&query=mi',
    ]) {
      expect(isRemoteBlockedPath(p), p).toBe(false);
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(isRemoteBlockedPath(p, method), `${method} ${p}`).toBe(true);
    }
  });

  it('still blocks what is next to them', () => {
    for (const p of ['/api/repos/3/pulls/search/x', '/api/repos/3/labels/1', '/api/repos/3/users/x', '/api/repos/3/settings', '/api/repos/3/pullsx']) {
      expect(isRemoteBlockedPath(p), p).toBe(true);
    }
  });
});

describe('the phone\'s own push routes (§97)', () => {
  it('are served for their methods only', () => {
    expect(isRemoteBlockedPath('/api/remote/push', 'PUT')).toBe(false);
    expect(isRemoteBlockedPath('/api/remote/push', 'DELETE')).toBe(false);
    expect(isRemoteBlockedPath('/api/remote/push/test', 'POST')).toBe(false);
    expect(isRemoteBlockedPath('/api/remote/push/test', 'GET')).toBe(true);
    expect(isRemoteBlockedPath('/api/remote/devices')).toBe(true);
  });
});

describe('remote_forbidden', () => {
  it('is told by the code of the error', () => {
    expect(isRemoteForbidden({ status: 403, code: 'remote_forbidden' })).toBe(true);
    expect(isRemoteForbidden({ status: 403, code: 'consent_required' })).toBe(false);
    expect(isRemoteForbidden(new Error('x'))).toBe(false);
    expect(isRemoteForbidden(null)).toBe(false);
  });

  it('knows the desktop-only routes the UI asks for by itself, and not the ones a phone is served', () => {
    for (const p of ['/api/setup', '/api/lsp/updates', '/api/whats-new', '/api/about', '/api/keep-awake', '/api/bots', '/api/claude/usage', '/api/sessions/3/claude/chats', '/api/repos/3/settings', '/api/repos/clone/1', '/api/lsp/go/install-plan', '/api/lsp/updates/check', '/api/sessions/3/suggestions', '/api/sessions/3/questions', '/api/sessions/3/details/projects', '/api/sessions/3/details/candidates?kind=label', '/api/sessions/3/reviewers/candidates', '/api/sessions/3/promote', '/api/sessions/3/checks/rerun', '/api/sessions/3/checks/rerun?x=1']) {
      expect(isRemoteBlockedPath(p), p).toBe(true);
    }
    for (const p of ['/api/repos', '/api/sessions', '/api/sessions/3', '/api/sessions/3/files', '/api/sessions/3/diffs', '/api/sessions/3/review', '/api/settings', '/api/language', '/api/consent', '/api/review-requests?refresh=1', '/api/remote/push', '/api/emojis', '/api/sessions/3/events', '/api/sessions/3/details', '/api/sessions/3/reviewers', '/api/sessions/3/checks/annotations', '/api/sessions/3/lsp/status?commit=abc', '/api/sessions/3/call-marks?path=a', '/api/sessions/3/lsp/hover', '/api/sessions/3/source/a.ts', '/api/sessions/3/token-kind', '/api/develop/status', '/api/sessions/3/claude', '/api/sessions/3/claude/sessions', '/api/sessions/3/worktree-changes/a/b/files']) {
      expect(isRemoteBlockedPath(p), p).toBe(false);
    }
  });
});

describe('addDeviceGate (Issue #1678)', () => {
  const read = (state: TailscaleState): { data: TailscaleStatus; isFetched: boolean } => ({ data: { state, cli: null, host: null, url: null, target: null, message: null }, isFetched: true });
  const URL_PLAIN = 'https://my-mac.tail1.ts.net';
  const kinds = (states: TailscaleState[], url: string | null | undefined) => states.map((s) => addDeviceGate(read(s), url).kind);

  it('allows serving, not_found and error; blocks the rest', () => {
    expect(kinds(['serving', 'not_found', 'error'], URL_PLAIN)).toEqual(['allowed', 'allowed', 'allowed']);
    expect(kinds(['off', 'not_running', 'no_https', 'funnel', 'conflict'], URL_PLAIN)).toEqual(Array(5).fill('blocked'));
  });

  it('only off asks to run serve first', () => {
    const states: TailscaleState[] = ['serving', 'not_found', 'error', 'off', 'not_running', 'no_https', 'funnel', 'conflict'];
    expect(states.filter((s) => addDeviceGate(read(s), URL_PLAIN).needsServe)).toEqual(['off']);
  });

  it('a port other than 443 in the saved URL lets off and conflict through, only those', () => {
    const url = `${URL_PLAIN}:8443`;
    expect(kinds(['off', 'conflict'], url)).toEqual(['allowed', 'allowed']);
    expect(kinds(['not_running', 'no_https', 'funnel'], url)).toEqual(Array(3).fill('blocked'));
    expect(addDeviceGate(read('off'), url).needsServe).toBe(false);
  });

  it('443, no URL and a URL that does not parse have no port', () => {
    for (const url of [`${URL_PLAIN}:443`, null, undefined, 'not a url', '']) expect(kinds(['off', 'conflict'], url), String(url)).toEqual(['blocked', 'blocked']);
  });

  it('with nothing read: a failed read allows (also while it is read again), none yet is checking', () => {
    expect(addDeviceGate({ data: undefined, isFetched: true }, URL_PLAIN)).toEqual({ kind: 'allowed', needsServe: false });
    expect(addDeviceGate({ data: undefined, isFetched: false }, URL_PLAIN)).toEqual({ kind: 'checking', needsServe: false });
  });
});

describe('pairingVerdict', () => {
  const dev = { id: 3, name: 'Pixel 9' };
  it('the same code used with a device: added', () => {
    expect(pairingVerdict('ABCD2345', { code: 'ABCD2345', state: 'used', device: dev })).toEqual({ kind: 'added', name: 'Pixel 9' });
  });
  it('the same code active, or used while the device is being saved: wait', () => {
    expect(pairingVerdict('ABCD2345', { code: 'ABCD2345', state: 'active', device: null })).toEqual({ kind: 'wait' });
    expect(pairingVerdict('ABCD2345', { code: 'ABCD2345', state: 'used', device: null })).toEqual({ kind: 'wait' });
  });
  it('none: unusable', () => {
    expect(pairingVerdict('ABCD2345', { code: null, state: 'none', device: null })).toEqual({ kind: 'unusable' });
  });
  it('another code, whatever its state: unusable', () => {
    for (const state of ['active', 'used'] as const) {
      expect(pairingVerdict('ABCD2345', { code: 'WXYZ6789', state, device: state === 'used' ? dev : null }), state).toEqual({ kind: 'unusable' });
    }
  });
});
