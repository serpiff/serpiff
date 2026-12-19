// @vitest-environment happy-dom
//
// The real `App` over a remote connection (docs/design.md §94, §96): nothing is asked that the outward listener refuses. `request()` would
// answer such a request with a local 403, so what is counted is every path `isRemoteBlockedPath()` is asked about and answers true for:
// a part that asks anyway is a request that should not be made at all.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COMMITS_BRANCHES, DIFF_ROWS, FILES, REPO, SESSION_INFO, SESSIONS } from '../.storybook/fixtures';
import { apiGet } from './api/client';
import { App } from './App';
import { isRemoteBlockedPath } from './lib/remoteAccess';
import { useAppStore } from './store';

const blocked: string[] = [];
vi.mock('./lib/remoteAccess', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./lib/remoteAccess')>();
  return {
    ...orig,
    isRemoteBlockedPath: (path: string, method = 'GET') => {
      const r = orig.isRemoteBlockedPath(path, method);
      if (r) blocked.push(`${method} ${path}`);
      return r;
    },
  };
});

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Streams and sockets do not go through `request()`: their URLs are recorded and checked against the same allowlist.
const streamUrls: string[] = [];
class FakeEventSource {
  constructor(url: string | URL) {
    streamUrls.push(`SSE ${String(url)}`);
  }
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
class FakeWebSocket {
  constructor(url: string | URL) {
    streamUrls.push(`WS ${String(url)}`);
  }
  addEventListener() {}
  removeEventListener() {}
  close() {}
  send() {}
}
// Every diff body counts as in view, so the bodies are drawn (happy-dom has no layout).
class AlwaysVisibleObserver {
  private cb: IntersectionObserverCallback;
  constructor(cb: IntersectionObserverCallback) {
    this.cb = cb;
  }
  observe(target: Element) {
    queueMicrotask(() => this.cb([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
  }
  disconnect() {}
  unobserve() {}
  takeRecords() {
    return [];
  }
}
(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = AlwaysVisibleObserver;
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;

/** The streams opened that the outward listener would refuse (a socket is never served; an event stream only on its allowed route). */
function refusedStreams(): string[] {
  return streamUrls.filter((u) => {
    const [kind, url] = u.split(' ');
    const path = new URL(url, 'http://x').pathname;
    return kind === 'WS' ? path.startsWith('/api/') : isRemoteBlockedPath(path, 'GET');
  });
}

let container: HTMLDivElement;
let root: Root | undefined;
let qc: QueryClient;

let diffRequests = 0;
const posts: { path: string; headers: unknown }[] = [];
const gets: string[] = [];
/** What `lsp/status` answers (§96): the languages the fixture's files use, in the states the footer and the trust row are drawn from. */
const LSP_STATUS = {
  enabled: true,
  languages: {
    // The extensions are the fixture files' (`.ts`, `.tsx`, `.json`, `.md`), so each language has a file in the diff.
    rust: { enabled: true, state: 'untrusted', extensions: ['ts', 'tsx'] },
    typescript: { enabled: true, state: 'failed', reason: 'typescript-language-server was not found', extensions: ['json'] },
    go: { enabled: true, state: 'ready', extensions: ['md'] },
  },
};
const DIFF = {
  rows: DIFF_ROWS,
  added: 2,
  removed: 1,
  binary: false,
  too_large: false,
  head_sha: SESSION_INFO.head_sha,
  decls: null,
  decls_unavailable: null,
};

const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));

async function mount(info: unknown, saved: Record<string, unknown> = {}) {
  vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    const path = String(url).split('?')[0];
    if ((init?.method ?? 'GET') === 'GET') gets.push(String(url));
    if (init?.method === 'POST') posts.push({ path, headers: init.headers });
    // A direct `fetch` (`api/voice.ts`) skips `request()`'s check: counted here.
    isRemoteBlockedPath(String(url), init?.method ?? 'GET');
    if (path === `/api/sessions/${SESSION_INFO.id}`) return json(info);
    if (path === '/api/sessions') return json(SESSIONS);
    if (path === '/api/repos') return json([REPO]);
    if (path.endsWith('/commits')) return json(COMMITS_BRANCHES);
    if (path.endsWith('/files')) return json(FILES);
    if (path.endsWith('/lsp/status')) return json(LSP_STATUS);
    // A minimal diff for every file, so the diff bodies are drawn and what they read is counted (call marks, token kinds, Stories, Ask).
    if (path.includes('/diff/') || path.includes('/since-viewed/')) {
      diffRequests++;
      return json(DIFF);
    }
    if (path.endsWith('/diffs')) return json(FILES.map((f) => ({ path: f.path, diff: DIFF, rendered: null })));
    return new Promise(() => {});
  });
  blocked.length = 0;
  streamUrls.length = 0;
  diffRequests = 0;
  posts.length = 0;
  gets.length = 0;
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // What a Mac session may have saved is restored here: the right panel, the terminal, the Calls and Usages panels.
  useAppStore.setState({ ...useAppStore.getInitialState(), selectedSessionId: info === null ? null : SESSION_INFO.id, windowWidth: 1920, ...saved });
  window.innerWidth = typeof saved.windowWidth === 'number' ? saved.windowWidth : 1920;
  // A second mount in one test starts from nothing.
  if (root !== undefined) {
    act(() => root!.unmount());
    container.remove();
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(QueryClientProvider, { client: qc }, createElement(App)));
  });
  for (let i = 0; i < 20; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 5))));
}

afterEach(() => {
  vi.unstubAllGlobals();
  if (root !== undefined) act(() => root!.unmount());
  root = undefined;
  container.remove();
});

beforeEach(() => {
  blocked.length = 0;
});

describe('App over a remote connection', () => {
  it('counts what it should: a refused request is recorded', async () => {
    await mount(null);
    await expect(apiGet('/api/setup')).rejects.toMatchObject({ code: 'remote_forbidden' });
    expect(blocked).toContain('GET /api/setup');
    expect(refusedStreams()).toEqual([]);
  });

  it('asks for nothing the outward listener refuses: the home', async () => {
    await mount(null);
    expect(blocked).toEqual([]);
    expect(refusedStreams()).toEqual([]);
  });

  it('asks for nothing the outward listener refuses: a pull request session', async () => {
    await mount(SESSION_INFO);
    // The files' diffs are served and read, so the file sections' own reads are in the count.
    // happy-dom has no layout, so the rows of a body may stay asleep: call marks and hover are checked on their hooks.
    expect(diffRequests).toBeGreaterThan(0);
    expect(blocked).toEqual([]);
    expect(refusedStreams()).toEqual([]);
  });

  // §96: the language server's status is answered, so the footer and the trust row are drawn from it, and nothing they read is refused
  // (no install-plan, `/api/setup` or `/api/lsp/updates` from a notice row or Calls).
  it('asks for nothing the outward listener refuses: untrusted, failed and ready languages (wide)', async () => {
    await mount(SESSION_INFO, { sidebarPanel: 'calls' });
    expect(blocked).toEqual([]);
    expect(refusedStreams()).toEqual([]);
    // The trust row is offered although `/api/setup` is not read from outside.
    // Opening the notices list shows the row, and its button asks the trust of the PR (no `/api/setup` read behind it).
    const click = async (el: Element | undefined) => {
      expect(el).toBeDefined();
      await act(async () => void (el as HTMLElement).click());
    };
    await click([...document.querySelectorAll('button')].find((b) => /warnings?/.test(b.getAttribute('aria-label') ?? '')));
    await click([...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Turn on…' || b.textContent === 'Turn on…'));
    await click([...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Trust this PR')));
    const trust = posts.find((p) => p.path.endsWith('/lsp/trust'));
    expect(trust).toBeDefined();
    expect(JSON.stringify(trust?.headers)).toMatch(/x-serpiff-trust/i);
    expect(blocked).toEqual([]);
  });

  // §96: a slot lost while the session is open (`unassigned`) is taken again by `Prepare worktree`, which is `GET ?open=1`.
  it('shows the no-worktree notice and Prepare worktree, which sends ?open=1', async () => {
    await mount({ ...SESSION_INFO, worktree_status: 'unassigned' });
    const click = async (el: Element | undefined) => {
      expect(el).toBeDefined();
      await act(async () => void (el as HTMLElement).click());
    };
    await click([...document.querySelectorAll('button')].find((b) => /warnings?/.test(b.getAttribute('aria-label') ?? '')));
    gets.length = 0;
    await click([...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent)?.includes('Prepare worktree')));
    expect(gets.some((u) => u.includes(`/api/sessions/${SESSION_INFO.id}?open=1`))).toBe(true);
    expect(blocked).toEqual([]);
  });

  it('asks for nothing the outward listener refuses: untrusted, failed and ready languages (narrow)', async () => {
    await mount(SESSION_INFO, { windowWidth: 400 });
    expect(blocked).toEqual([]);
    // §92 / §96: the "⋯" menu has the trust row's `Turn on…`.
    const more = [...document.querySelectorAll('button')].find((b) => /^More/.test(b.getAttribute('aria-label') ?? ''));
    expect(more).toBeDefined();
    await act(async () => void (more as HTMLElement).click());
    expect([...document.querySelectorAll('button')].some((b) => (b.getAttribute('aria-label') ?? b.textContent) === 'Turn on…')).toBe(true);
    expect(blocked).toEqual([]);
    expect(refusedStreams()).toEqual([]);
  });

  it('asks for nothing the outward listener refuses: saved Calls, right panel and terminal states', async () => {
    await mount(SESSION_INFO, { sidebarPanel: 'calls', rightPanelTab: 'claude', terminalOpen: true, sidebarLastPanel: 'callers' });
    expect(blocked).toEqual([]);
    expect(container.querySelector('[data-right-panel]')).toBeNull();
    expect(container.querySelector('[data-right-rail]')).toBeNull();
    await mount(SESSION_INFO, { sidebarPanel: 'callers' });
    expect(blocked).toEqual([]);
    // Rendered with Details open: what it reads is counted. (Hover is checked on `useHover` itself, `api/useHoverRemote.dom.test.ts`.)
    await mount(SESSION_INFO, { sidebarPanel: 'reviewers' });
    expect(blocked).toEqual([]);
    expect(refusedStreams()).toEqual([]);
  });

  it('asks for nothing the outward listener refuses: a local branch session', async () => {
    await mount({ ...SESSION_INFO, kind: { type: 'local_branch', name: 'feature' }, branch_pr: null });
    expect(blocked).toEqual([]);
    expect(refusedStreams()).toEqual([]);
  });
});
