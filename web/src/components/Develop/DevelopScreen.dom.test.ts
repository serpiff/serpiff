// @vitest-environment happy-dom
//
// The Develop mode's screen (docs/design.md §59 「画面」): the chat of the open worktree, the header,
// the empty state, the polling of the marks, and the mode toggle.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { deleteRepoMutationOptions, keys } from '../../api/queries';
import { MutationObserver as QueryMutationObserver } from '@tanstack/react-query';
import { CHROME_WEB_STORE_URL } from '../../lib/chromeWebStore';
import { useAppStore } from '../../store';
import { resetDevelopScreenMemory } from '../../lib/developScreenMemory';
import { DevelopScreen } from './DevelopScreen';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiDelete = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
  apiDelete: (path: string) => apiDelete(path),
}));
let app = false;
const confirmAction = vi.fn<(message: string) => Promise<boolean>>();
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  confirmAction: (message: string) => confirmAction(message),
  isApp: () => app,
}));
const openExternal = vi.fn();
vi.mock('../../lib/externalLink', () => ({ openExternal: (href: string, isApp: boolean) => openExternal(href, isApp) }));
// The chat is its own screen (a WebSocket); here only which session it is for matters.
vi.mock('../ClaudeChat/ClaudeChat', () => ({
  ClaudeChat: ({ sessionId, chatId, draftChatId, draftDefault }: { sessionId: number; chatId?: number; draftChatId?: number; draftDefault?: boolean }) =>
    // Keyed like the real one: another session or chat is another connection (a new element).
    createElement('div', { key: `${sessionId}:${chatId ?? ''}`, 'data-testid': 'chat', 'data-session': sessionId, 'data-chat': chatId ?? '', 'data-draft': `${sessionId}:${draftChatId ?? chatId ?? ''}`, 'data-default': String(draftDefault) }, createElement('textarea', { 'data-chat-input': '' })),
}));

// The terminal is its own screen (xterm, WebSockets); here only whether and for which session it is
// mounted, and under which scope, matters. Like the real one it draws nothing while its flag is off.
vi.mock('../Terminal/TerminalPanel', () => ({
  TerminalPanel: ({ sessionId, scope }: { sessionId: number; scope?: string }) => {
    const open = useAppStore((s) => (scope === 'develop' ? s.developTerminalOpen : s.terminalOpen));
    return open ? createElement('section', { 'data-testid': 'terminal', 'data-session': sessionId, 'data-scope': scope }) : null;
  },
}));

// The rail's panels are covered by `SidebarPanels.develop.dom.test.ts`; here only that they are mounted, for which session,
// and with the rail's element handed over (Issue #1167, docs/design.md §68).
vi.mock('../Sidebar/SidebarPanels', () => ({
  SidebarPanels: ({ sessionId, railHost }: { sessionId: number; railHost?: HTMLElement | null }) =>
    createElement('div', { 'data-testid': 'panels', 'data-session': sessionId, 'data-rail': railHost ? 'host' : 'none' }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REPO = {
  id: 1,
  path: '/r',
  owner: 'noi',
  name: 'serpiff',
  worktree_root: null,
  created_at: '2026-09-01T09:00:00Z',
  effective_worktree_root: '/w',
  develop_worktree_dir: '/d/serpiff',
  develop_worktree_dir_display: '~/d/serpiff',
  clone_branch: null,
  clone_session_id: null,
  clone_missing: false,
  display_path: '/r',
  default_base_ref: 'origin/main',
  default_base_ref_source: 'origin_head',
  setup_script: null,
};

const worktree = (id: number, dir: string, branch: string, develop = true) => ({
  id,
  repo_id: 1,
  kind: { type: 'local_branch', name: branch },
  title: null,
  base_ref: 'origin/main',
  head_sha: 'a'.repeat(40),
  merge_base_sha: 'b'.repeat(40),
  worktree_path: `/d/serpiff/${dir}`,
  worktree_mode: develop ? 'develop' : 'managed',
  develop,
  branch_pr: null,
  created_at: '2026-09-01T09:00:00Z',
  updated_at: '2026-09-01T09:00:00Z',
  last_opened_at: '2026-09-01T09:00:00Z',
  remote_head: null,
  review_state: null,
  pr_state: null,
  head_label: null,
  setup: null,
});

const pr = (number: number, state = 'open') => ({ number, title: `PR ${number}`, state, head_sha: null });
const prSession = (id: number, number: number) => ({
  ...(worktree(id, `pr${number}`, 'x', false) as object),
  kind: { type: 'pull_request', number },
  title: `PR ${number}`,
});

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let sessions: unknown[];
let chats: { session_id: number; chat_id: number; title: string; claude: string | null; removing?: boolean }[];

beforeEach(() => {
  sessions = [worktree(1, 'fix-login', 'noi/fix-login'), worktree(2, 'i55-callers', 'noi/i55'), worktree(3, 'review', 'rv', false)];
  resetDevelopScreenMemory();
  apiGet.mockReset();
  apiPost.mockReset();
  apiDelete.mockReset();
  confirmAction.mockReset();
  chats = [{ session_id: 1, chat_id: 11, title: '', claude: 'busy' }];
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/repos') return [REPO];
    if (path === '/api/sessions') return sessions;
    if (path === '/api/develop/status') return chats;
    if (path === '/api/claude/usage') return { windows: [], received_at: null };
    throw new Error(`unexpected GET ${path}`);
  });
  useAppStore.setState({ appMode: 'develop', developSessionId: null, developChatId: null, selectedSessionId: 3, developListWidth: 260, developTerminalOpen: false, terminalOpen: false, remoteAccessOpen: false });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(DevelopScreen)));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

const chat = () => container.querySelector('[data-testid="chat"]');

const deleteRepoButton = () => container.querySelector<HTMLButtonElement>('nav button[aria-label="Delete repository serpiff"]');
const click = (el: Element) =>
  act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });

describe('DevelopScreen', () => {
  it('has the feedback button at the bottom of the worktree list column, outside the scrolling list (Issue #1476)', async () => {
    await mount();
    const button = container.querySelector<HTMLButtonElement>('[data-rail-action="feedback"]')!;
    expect(button).not.toBeNull();
    const column = container.querySelector('nav')!.closest('[class*="listColumn"]')!;
    expect(column.contains(button)).toBe(true);
    expect(container.querySelector('nav')!.contains(button)).toBe(false);
    // After the list in the document order: the column's last child holds it.
    expect(column.lastElementChild!.contains(button)).toBe(true);
  });

  it('has the phone button right of the feedback button in the footer band, and it opens the dialog by the store flag (Issue #1548)', async () => {
    await mount();
    const footer = container.querySelector('[data-rail-action="feedback"]')!.parentElement!;
    expect([...footer.children].map((b) => b.getAttribute('data-rail-action'))).toEqual(['feedback', 'remote-access']);
    expect(useAppStore.getState().remoteAccessOpen).toBe(false);
    await click(footer.querySelector('[data-rail-action="remote-access"]')!);
    expect(useAppStore.getState().remoteAccessOpen).toBe(true);
  });

  it('has the Chrome extension button at the right end of the footer band in the app, opening the store page (Issue #1570)', async () => {
    app = true;
    try {
      await mount();
      const footer = container.querySelector('[data-rail-action="feedback"]')!.parentElement!;
      expect([...footer.children].map((b) => b.getAttribute('data-rail-action'))).toEqual(['feedback', 'remote-access', 'chrome-extension']);
      openExternal.mockClear();
      await click(footer.querySelector('[data-rail-action="chrome-extension"]')!);
      expect(openExternal).toHaveBeenCalledTimes(1);
      expect(openExternal.mock.calls[0][0]).toBe(CHROME_WEB_STORE_URL);
    } finally {
      app = false;
    }
  });

  it('opens the first worktree when none is remembered, and remembers it', async () => {
    await mount();
    expect(chat()!.getAttribute('data-session')).toBe('1');
    expect(useAppStore.getState().developSessionId).toBe(1);
    // The header: the toggle (Develop is the current mode), the name and the branch.
    expect(container.querySelector('button[aria-label="Develop mode"]')!.getAttribute('aria-pressed')).toBe('true');
    expect(container.textContent).toContain('noi/fix-login');
  });

  it('shows only the sessions of the Develop list', async () => {
    await mount();
    const names = [...container.querySelectorAll('nav button[title^="/d/"]')].map((b) => b.getAttribute('title'));
    expect(names).toEqual(['/d/serpiff/fix-login', '/d/serpiff/i55-callers']);
  });

  it('comes back to the remembered worktree, and picking another switches the chat', async () => {
    useAppStore.setState({ developSessionId: 2 });
    await mount();
    expect(chat()!.getAttribute('data-session')).toBe('2');
    await act(async () => {
      container.querySelector('button[title="/d/serpiff/fix-login"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(chat()!.getAttribute('data-session')).toBe('1');
    expect(useAppStore.getState().developSessionId).toBe(1);
    // The Review mode's own selection is untouched.
    expect(useAppStore.getState().selectedSessionId).toBe(3);
  });

  it('a remembered worktree that is gone falls to the first one', async () => {
    useAppStore.setState({ developSessionId: 99 });
    await mount();
    expect(chat()!.getAttribute('data-session')).toBe('1');
    expect(useAppStore.getState().developSessionId).toBe(1);
  });

  it('with no worktree: only the New worktree button, which opens the dialog', async () => {
    sessions = [worktree(3, 'review', 'rv', false)];
    await mount();
    expect(chat()).toBeNull();
    const button = [...container.querySelectorAll('main button')].find((b) => b.textContent === 'New worktree')!;
    expect(button).toBeTruthy();
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Repository');
  });

  it('with no repository: says so with a New repository button; registering shows the repository in the list and chooses nothing', async () => {
    let repos: unknown[] = [];
    useAppStore.setState({ lastRepoId: null });
    sessions = [];
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return repos;
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return [];
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      throw new Error(`unexpected GET ${path}`);
    });
    apiPost.mockImplementation(async (path) => {
      if (path === '/api/repos') {
        repos = [{ ...REPO, clone_branch: 'main' }];
        return REPO;
      }
      throw new Error(`unexpected POST ${path}`);
    });
    await mount();
    const main = container.querySelector('main')!;
    expect(main.textContent).toContain('No repositories yet');
    expect(main.textContent).not.toContain('No worktrees yet');
    const buttons = [...main.querySelectorAll('button')].map((b) => b.textContent);
    expect(buttons).toEqual(['New repository']);
    await act(async () => {
      main.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('New repository');
    const path = document.getElementById('nrd-path') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(path, '/r');
      path.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(apiPost).toHaveBeenCalledWith('/api/repos', { path: '/r' });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // The list has the heading and the default-branch row; nothing is chosen, so the middle is the usual empty state.
    expect(container.querySelector('nav button[title="/r"]')).not.toBeNull();
    expect(chat()).toBeNull();
    expect(container.querySelector('main')!.textContent).toContain('Choose a worktree');
    expect(container.querySelector('main')!.textContent).toContain('New worktree');
    expect(container.querySelector('main')!.textContent).not.toContain('No repositories yet');
    expect(useAppStore.getState().developSessionId).toBeNull();
    expect(useAppStore.getState().lastRepoId).toBe(1);
  });

  it('opens the worktree just made, even while the list is still being read again', async () => {
    await mount();
    const created = { ...worktree(7, 'brand-new', 'noi/brand-new'), notes: [] };
    apiPost.mockResolvedValue(created);
    // The server's list has it, but the answer comes late: the screen must not fall back to the first row.
    let release: (v: unknown) => void = () => {};
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO];
      if (path === '/api/sessions') return new Promise((resolve) => (release = resolve));
      if (path === '/api/develop/status') return [];
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      throw new Error(`unexpected GET ${path}`);
    });
    await act(async () => {
      [...container.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'New worktree')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const name = document.getElementById('nwd-branch') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'noi/brand-new');
      name.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(chat()!.getAttribute('data-session')).toBe('7');
    expect(useAppStore.getState().developSessionId).toBe(7);
    await act(async () => {
      release([...sessions, worktree(7, 'brand-new', 'noi/brand-new')]);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(chat()!.getAttribute('data-session')).toBe('7');
  });

  it('stops reading the marks once the screen is gone (the Develop mode is left)', async () => {
    await mount();
    const calls = () => apiGet.mock.calls.filter(([p]) => p === '/api/develop/status').length;
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client }, createElement('div')));
    });
    // Polling is by `refetchInterval` of an observer: with none mounted nothing is asked.
    const before = calls();
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['develop', 'status'] });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(calls()).toBe(before);
  });

  it('reads the Claude usage while the screen is up, and stops once it is gone (§60)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await mount();
      const calls = () => apiGet.mock.calls.filter(([p]) => p === '/api/claude/usage').length;
      expect(calls()).toBeGreaterThan(0);
      const up = calls();
      await act(async () => {
        vi.advanceTimersByTime(2100);
      });
      expect(calls()).toBeGreaterThan(up);
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client }, createElement('div')));
      });
      const before = calls();
      await act(async () => {
        vi.advanceTimersByTime(6000);
      });
      expect(calls()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the toggle goes back to the Review mode', async () => {
    await mount();
    await act(async () => {
      container.querySelector('button[aria-label="Develop mode"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(useAppStore.getState().appMode).toBe('review');
  });

  // docs/design.md §18 「手動」, §59: the "…" menu (Setup…, Keyboard shortcuts) is at the header's far right, with a worktree open or not.
  it('has the … button at the right end of the header with a worktree open, after the Open in Review button', async () => {
    await mount();
    const more = container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!;
    const review = container.querySelector<HTMLButtonElement>('button[aria-label="Open in Review"]')!;
    expect(more).not.toBeNull();
    expect(review.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(more.closest('[class*="headerBar"]')!.lastElementChild).toBe(more.parentElement);
    await act(async () => more.click());
    expect([...container.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)).toEqual(['Setup…', 'Keyboard shortcuts?']);
  });

  // Exactly one of the header's two right-end groups pushes to the right (`margin-left: auto`): the end group when there is
  // a row, the "…" button alone when there is not. Both would split the free space.
  const click = (el: Element) =>
    act(async () => {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  const menuWrapper = () => container.querySelector('button[aria-label="More actions"]')!.parentElement!;
  const pushesRight = () => container.querySelector('button[aria-label="Settings"]')!.parentElement!.className.includes('appMenuAlone');
  const hasEndGroup = () => container.querySelector('[class*="headerEnd"]') !== null;

  it('has the … button with no worktree too, pushed to the right by itself', async () => {
    sessions = [];
    await mount();
    expect(container.querySelector('button[aria-label="Open in Review"]')).toBeNull();
    expect(container.querySelector('button[aria-label="More actions"]')).not.toBeNull();
    expect(hasEndGroup()).toBe(false);
    expect(pushesRight()).toBe(true);
  });

  // docs/design.md §83: the gear, left of the "…", with or without a row; it opens the Develop form of the settings popover.
  it('has the gear left of the … button, with or without a worktree, and it opens the settings', async () => {
    sessions = [];
    await mount();
    const gear = () => container.querySelector('button[aria-label="Settings"]')!;
    expect(gear().nextElementSibling).toBeNull();
    expect(gear().parentElement!.nextElementSibling).toBe(menuWrapper());
    await click(gear());
    expect(useAppStore.getState().settingsOpen).toBe(true);
    expect(document.body.textContent).toContain('Voice input model');
    expect(document.body.textContent).not.toContain('Repository settings');
    await click(gear());
    expect(useAppStore.getState().settingsOpen).toBe(false);
  });

  it('puts the gear after the end group and before the … button while a worktree is open, without pushing', async () => {
    await mount();
    const gearWrap = container.querySelector('button[aria-label="Settings"]')!.parentElement!;
    const endGroup = container.querySelector('[class*="headerEnd"]')!;
    expect(endGroup.nextElementSibling).toBe(gearWrap);
    expect(gearWrap.nextElementSibling).toBe(menuWrapper());
    expect(gearWrap.className).not.toContain('appMenuAlone');
  });

  it('closes the settings when the window goes to Review, even by something other than a click on the toggle', async () => {
    await mount();
    await click(container.querySelector('button[aria-label="Settings"]')!);
    expect(useAppStore.getState().settingsOpen).toBe(true);
    await act(async () => useAppStore.getState().setAppMode('review'));
    expect(useAppStore.getState().settingsOpen).toBe(false);
  });

  it('leaves the pushing to the end group while a worktree is open', async () => {
    await mount();
    expect(hasEndGroup()).toBe(true);
    expect(pushesRight()).toBe(false);
  });

  it('has the … button at the end of the header after a default-branch row failed to open', async () => {
    sessions = [];
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [{ ...REPO, clone_branch: 'main' }];
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return [];
      throw new Error(`unexpected GET ${path}`);
    });
    apiPost.mockImplementation(() => Promise.reject(new Error('boom')));
    await mount();
    await click(container.querySelector('nav button[title="/r"]')!);
    await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
    expect(container.querySelector('main [role="alert"]')).not.toBeNull();
    expect(menuWrapper().parentElement!.lastElementChild).toBe(menuWrapper());
    expect(pushesRight()).toBe(false);
  });


  it('has the … button while a default-branch row is being opened (the row is shown in the header)', async () => {
    sessions = [];
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [{ ...REPO, clone_branch: 'main' }];
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return [];
      throw new Error(`unexpected GET ${path}`);
    });
    apiPost.mockImplementation(() => new Promise(() => {}));
    await mount();
    await click(container.querySelector('nav button[title="/r"]')!);
    expect(container.querySelector('button[aria-label="More actions"]')).not.toBeNull();
    expect(menuWrapper().parentElement!.lastElementChild).toBe(menuWrapper());
    expect(hasEndGroup()).toBe(true);
    expect(pushesRight()).toBe(false);
  });

  it('reads the marks from /api/develop/status', async () => {
    await mount();
    expect(apiGet).toHaveBeenCalledWith('/api/develop/status');
    expect(container.querySelector('[role="img"][data-mark="busy"]')).not.toBeNull();
  });
});

// docs/design.md §59 「ターミナル」: a button in the footer's right (like Review's), and a panel under the chat.
describe('DevelopScreen terminal', () => {
  const toggle = () => container.querySelector('button[aria-label="Terminal"]') as HTMLButtonElement | null;
  const terminal = () => container.querySelector('[data-testid="terminal"]');
  const click = (el: Element) =>
    act(async () => {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

  it('has the button while a worktree is open; it opens the Develop terminal for that worktree, apart from the Review one', async () => {
    await mount();
    expect(toggle()).not.toBeNull();
    // In the footer (§60), not in the header bar.
    expect(toggle()!.closest('[data-footer]')).not.toBeNull();
    expect(toggle()!.closest('header')).toBeNull();
    expect(toggle()!.getAttribute('aria-pressed')).toBe('false');
    expect(terminal()).toBeNull();
    await click(toggle()!);
    expect(useAppStore.getState().developTerminalOpen).toBe(true);
    expect(useAppStore.getState().terminalOpen).toBe(false);
    expect(toggle()!.getAttribute('aria-pressed')).toBe('true');
    expect(terminal()!.getAttribute('data-session')).toBe('1');
    expect(terminal()!.getAttribute('data-scope')).toBe('develop');
    // The panel is below the chat, inside `main`.
    expect(container.querySelector('main [data-testid="terminal"]')).not.toBeNull();
    await click(container.querySelector('button[title="/d/serpiff/i55-callers"]')!);
    expect(terminal()!.getAttribute('data-session')).toBe('2');
    await click(toggle()!);
    expect(useAppStore.getState().developTerminalOpen).toBe(false);
  });

  it('tells the keys which worktree it can be aimed at, and puts that back when it goes away', async () => {
    await mount();
    expect(useAppStore.getState().developTerminalSession).toBe(1);
    await click(container.querySelector('button[title="/d/serpiff/i55-callers"]')!);
    expect(useAppStore.getState().developTerminalSession).toBe(2);
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client }, createElement('div')));
    });
    expect(useAppStore.getState().developTerminalSession).toBeNull();
    expect(useAppStore.getState().developDialogOpen).toBe(false);
  });

  it('tells the keys while the New worktree dialog is open', async () => {
    await mount();
    await click([...container.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'New worktree')!);
    expect(useAppStore.getState().developDialogOpen).toBe(true);
    await click([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Cancel')!);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(useAppStore.getState().developDialogOpen).toBe(false);
  });

  it('tells the keys while the delete dialog is open', async () => {
    await mount();
    await click(container.querySelector('button[aria-label="Actions for fix-login"]')!);
    await click([...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'Delete')!);
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(useAppStore.getState().developDialogOpen).toBe(true);
    await click([...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent === 'Cancel')!);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(useAppStore.getState().developDialogOpen).toBe(false);
  });

  it('has neither the button nor the panel with no worktree', async () => {
    sessions = [worktree(3, 'review', 'rv', false)];
    useAppStore.setState({ developTerminalOpen: true });
    await mount();
    expect(toggle()).toBeNull();
    expect(terminal()).toBeNull();
    expect(useAppStore.getState().developTerminalSession).toBeNull();
  });

  it('has neither while a default-branch row is being opened, nor after it failed', async () => {
    sessions = [];
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [{ ...REPO, clone_branch: 'main' }];
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return [];
      throw new Error(`unexpected GET ${path}`);
    });
    let fail: (e: unknown) => void = () => {};
    apiPost.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    useAppStore.setState({ developTerminalOpen: true });
    await mount();
    await click(container.querySelector('nav button[title="/r"]')!);
    expect(toggle()).toBeNull();
    expect(terminal()).toBeNull();
    expect(useAppStore.getState().developTerminalSession).toBeNull();
    await act(async () => {
      fail(new Error('boom'));
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(container.querySelector('main [role="alert"]')).not.toBeNull();
    expect(toggle()).toBeNull();
    expect(terminal()).toBeNull();
  });
});

describe('DevelopScreen: the repository heading "+" (Issue #1215)', () => {
  it('opens New worktree on that repository, even when the chosen row is in another one; the list\'s own "+" goes back to the chosen row\'s', async () => {
    const other = { ...REPO, id: 2, name: 'orca', display_path: '~/r/orca', clone_branch: 'main' };
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO, other];
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return chats;
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      throw new Error(`unexpected GET ${path}`);
    });
    const click = (el: Element) =>
      act(async () => {
        el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    const cancel = () =>
      click([...document.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!);
    await mount();
    await vi.waitFor(() => expect(container.querySelector('nav button[aria-label="New worktree in orca"]')).not.toBeNull());
    await click(container.querySelector('nav button[aria-label="New worktree in orca"]')!);
    await vi.waitFor(() => expect(document.getElementById('nwd-repo')).not.toBeNull());
    expect((document.getElementById('nwd-repo') as HTMLSelectElement).value).toBe('2');
    await cancel();
    expect(document.getElementById('nwd-repo')).toBeNull();
    await click(container.querySelector('nav button[aria-label="New worktree"]')!);
    await vi.waitFor(() => expect(document.getElementById('nwd-repo')).not.toBeNull());
    expect((document.getElementById('nwd-repo') as HTMLSelectElement).value).toBe('1');
  });
});

describe('DevelopScreen: Open in Develop on a Review PR session (Issue #1168)', () => {
  it('opens the New worktree dialog on the PR\'s repository with Branch #N, then clears the request', async () => {
    await mount();
    act(() => useAppStore.getState().requestDevelopFromPr(1, 12));
    await vi.waitFor(() => expect(document.getElementById('nwd-branch')).not.toBeNull());
    expect((document.getElementById('nwd-branch') as HTMLInputElement).value).toBe('#12');
    expect((document.getElementById('nwd-repo') as HTMLSelectElement).value).toBe('1');
    act(() => {
      [...document.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.getElementById('nwd-branch')).toBeNull();
    expect(useAppStore.getState().developPrRequest).toBeNull();
  });

  it('after the dialog makes a worktree, asks for its PR once, and shows the badge from the first paint from the create response alone', async () => {
    const branch_pr = { number: 12, title: 'Twelve', state: 'open', head_sha: null };
    // Neither the lookup nor the list read after the create ever answers (the list would have no PR anyway):
    // only the create response can be the badge's source.
    const made = { ...worktree(9, 'pr-12', 'noi/pr-12'), branch_pr: null };
    apiPost.mockImplementation((path) => {
      if (path === '/api/repos/1/develop') {
        const before = apiGet.getMockImplementation()!;
        apiGet.mockImplementation((p) => (p === '/api/sessions' ? new Promise(() => {}) : before(p)));
        return Promise.resolve({ ...made, branch_pr, notes: [] });
      }
      if (String(path).endsWith('/branch-pr')) return new Promise(() => {});
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });
    await mount();
    // Create waits for the answer of the target (asked at once when it is pressed before the 300ms), then goes on in the background.
    const inner = apiGet.getMockImplementation()!;
    apiGet.mockImplementation((p) =>
      p.startsWith('/api/repos/1/develop/target?')
        ? Promise.resolve({ kind: 'remote_branch', branch: 'noi/pr-12', worktree: null, pull_request: { number: 12, title: 'Twelve' }, path_exists: false })
        : inner(p),
    );
    act(() => useAppStore.getState().requestDevelopFromPr(1, 12));
    await vi.waitFor(() => expect(document.getElementById('nwd-branch')).not.toBeNull());
    await act(async () => {
      document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 30));
    });
    // (The row selected at mount has its own lookup; only the made session's is counted.)
    expect(apiPost.mock.calls.filter(([path]) => path === '/api/sessions/9/branch-pr')).toHaveLength(1);
    expect(container.querySelector('a[data-state]')!.getAttribute('aria-label')).toBe('#12 Twelve (Open)');
  });

  it('does not open the dialog again after Review and back (the request is dropped on leaving Develop)', async () => {
    await mount();
    act(() => useAppStore.getState().requestDevelopFromPr(1, 12));
    await vi.waitFor(() => expect(document.getElementById('nwd-branch')).not.toBeNull());
    act(() => useAppStore.getState().setAppMode('review'));
    expect(useAppStore.getState().developPrRequest).toBeNull();
    act(() => useAppStore.getState().setAppMode('develop'));
    expect(document.getElementById('nwd-branch')).toBeNull();
  });

  it('closes the dialog when another session is opened in Develop meanwhile', async () => {
    await mount();
    act(() => useAppStore.getState().requestDevelopFromPr(1, 12));
    await vi.waitFor(() => expect(document.getElementById('nwd-branch')).not.toBeNull());
    act(() => useAppStore.getState().openSessionInDevelop(2));
    expect(document.getElementById('nwd-branch')).toBeNull();
  });

  it('a request made before the screen is up opens the dialog when it mounts', async () => {
    useAppStore.getState().requestDevelopFromPr(1, 7);
    await mount();
    await vi.waitFor(() => expect((document.getElementById('nwd-branch') as HTMLInputElement | null)?.value).toBe('#7'));
  });
});

describe('DevelopScreen Open in Review (docs/design.md §59 「Develop のワークツリーを Review で開く」)', () => {
  const button = () => container.querySelector('button[aria-label="Open in Review"]') as HTMLButtonElement | null;
  const click = (el: Element) =>
    act(async () => {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

  it('is not drawn with no worktree shown', async () => {
    sessions = [worktree(3, 'review', 'rv', false)];
    await mount();
    expect(button()).toBeNull();
  });

  const pick = (dir: string) => click(container.querySelector(`nav button[title="/d/serpiff/${dir}"]`)!);

  it('is disabled with "No pull request for this branch yet" on a branch session without the PR badge (Issue #1168)', async () => {
    await mount();
    await pick('i55-callers');
    expect(button()!.disabled).toBe(true);
    expect(button()!.title).toBe('No pull request for this branch yet');
    await click(button()!);
    expect(useAppStore.getState().appMode).toBe('develop');
  });

  it("opens the badge's PR session in Review, keeping the Develop one", async () => {
    sessions = [{ ...(worktree(2, 'i55-callers', 'noi/i55') as object), branch_pr: pr(12) }, prSession(30, 12), prSession(31, 13)];
    await mount();
    await pick('i55-callers');
    expect(button()!.disabled).toBe(false);
    expect(button()!.title).toBe('Open in Review');
    await click(button()!);
    const s = useAppStore.getState();
    expect(s.appMode).toBe('review');
    expect(s.selectedSessionId).toBe(30);
    expect(s.developSessionId).toBe(2);
    expect(apiPost.mock.calls.some(([path]) => path === '/api/sessions')).toBe(false);
  });

  const branchWithPr = () => [{ ...(worktree(2, 'i55-callers', 'noi/i55') as object), branch_pr: pr(12) }];

  it("makes the badge's PR session with the PR picker's request when it has none, then opens it", async () => {
    sessions = [{ ...(worktree(2, 'i55-callers', 'noi/i55') as object), branch_pr: pr(12, 'merged') }];
    apiPost.mockImplementation(async (path) => (path === '/api/sessions' ? prSession(40, 12) : undefined));
    await mount();
    await pick('i55-callers');
    await click(button()!);
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBe(40));
    expect(apiPost).toHaveBeenCalledWith('/api/sessions', { repo_id: 1, kind: { type: 'pull_request', number: 12 } });
    const s = useAppStore.getState();
    expect(s.appMode).toBe('review');
    expect(s.developSessionId).toBe(2);
  });

  it('says a failed creation as a toast and stays in Develop', async () => {
    sessions = branchWithPr();
    apiPost.mockImplementation(async (path) => {
      if (path === '/api/sessions') throw new Error('cannot read the head');
      return undefined;
    });
    useAppStore.setState({ toasts: [] });
    await mount();
    await pick('i55-callers');
    await click(button()!);
    await vi.waitFor(() =>
      expect(useAppStore.getState().toasts.map((x) => x.text)).toEqual(["Couldn't open the pull request in Review (cannot read the head)"]),
    );
    expect(useAppStore.getState().appMode).toBe('develop');
  });

  it('opens the session a 409 names (the list was behind)', async () => {
    sessions = branchWithPr();
    apiPost.mockImplementation(async (path) => {
      if (path === '/api/sessions') throw new ApiError(409, 'exists', 77, undefined, undefined, undefined, 'session_already_exists');
      return undefined;
    });
    await mount();
    await pick('i55-callers');
    await click(button()!);
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBe(77));
    expect(useAppStore.getState().appMode).toBe('review');
  });

  it('sends one request for a second press while the creation is running, and the button is off meanwhile', async () => {
    sessions = branchWithPr();
    let finish: (v: unknown) => void = () => {};
    apiPost.mockImplementation((path) => (path === '/api/sessions' ? new Promise((resolve) => (finish = resolve)) : Promise.resolve(undefined)));
    await mount();
    await pick('i55-callers');
    await click(button()!);
    await vi.waitFor(() => expect(button()!.disabled).toBe(true));
    await click(button()!);
    expect(apiPost.mock.calls.filter(([path]) => path === '/api/sessions')).toHaveLength(1);
    await act(async () => finish(prSession(40, 12)));
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBe(40));
  });

  it('does not pull the reader back to Review when the creation ends after they left Develop', async () => {
    sessions = branchWithPr();
    let finish: (v: unknown) => void = () => {};
    apiPost.mockImplementation((path) => (path === '/api/sessions' ? new Promise((resolve) => (finish = resolve)) : Promise.resolve(undefined)));
    useAppStore.setState({ selectedSessionId: 1 });
    await mount();
    await pick('i55-callers');
    await click(button()!);
    await vi.waitFor(() => expect(button()!.disabled).toBe(true));
    act(() => useAppStore.getState().setAppMode('review'));
    await act(async () => finish(prSession(40, 12)));
    await vi.waitFor(() => expect(button()!.disabled).toBe(false));
    expect(useAppStore.getState().selectedSessionId).toBe(1);
  });

  it('opens an adopted pull request session itself, keeping the chat', async () => {
    sessions = [{ ...(worktree(1, 'p5', 'x') as object), kind: { type: 'pull_request', number: 5 }, title: 'Five' }, worktree(2, 'b', 'noi/b')];
    chats = [
      { session_id: 1, chat_id: 11, title: 'a', claude: null },
      { session_id: 1, chat_id: 12, title: 'b', claude: null },
    ];
    useAppStore.setState({ developSessionId: 1, developChatId: 12 });
    await mount();
    await click(button()!);
    const s = useAppStore.getState();
    expect(s.appMode).toBe('review');
    expect(s.selectedSessionId).toBe(1);
    expect(s.developSessionId).toBe(1);
    expect(s.developChatId).toBe(12);
  });

  it("opens the clone row's PR session", async () => {
    const made = { ...worktree(9, '', 'main'), worktree_path: '/r', worktree_mode: 'external', branch_pr: pr(4) };
    sessions = [made, prSession(49, 4)];
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [{ ...REPO, clone_branch: 'main', clone_session_id: 9 }];
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return [];
      throw new Error(`unexpected GET ${path}`);
    });
    await mount();
    await click(container.querySelector('nav button[title="/r"]')!);
    expect(button()!.disabled).toBe(false);
    await click(button()!);
    const s = useAppStore.getState();
    expect(s.appMode).toBe('review');
    expect(s.selectedSessionId).toBe(49);
    expect(s.developSessionId).toBe(9);
  });

  it('stays, disabled, while the clone row has no session and after it failed', async () => {
    sessions = [];
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [{ ...REPO, clone_branch: 'main' }];
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return [];
      throw new Error(`unexpected GET ${path}`);
    });
    let fail: (e: unknown) => void = () => {};
    apiPost.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    await mount();
    expect(button()).toBeNull();
    await click(container.querySelector('nav button[title="/r"]')!);
    expect(button()!.disabled).toBe(true);
    await click(button()!);
    expect(useAppStore.getState().appMode).toBe('develop');
    await act(async () => {
      fail(new Error('boom'));
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(container.querySelector('main [role="alert"]')).not.toBeNull();
    expect(button()!.disabled).toBe(true);
  });
});

describe('createDevelopMutationOptions (the sessions cache)', () => {
  it('puts a new session in the list and merges into an existing row instead of replacing it', async () => {
    const { createDevelopMutationOptions } = await import('../../api/queries');
    const { keys } = await import('../../api/queries');
    const qc = new QueryClient();
    const withRun = { ...worktree(1, 'a', 'a'), suggestion_run: { status: 'done' } };
    qc.setQueryData(keys.sessions(), [withRun]);
    const options = createDevelopMutationOptions(qc);
    const vars = { repoId: 1, request: { existing_path: '/x' } };
    options.onSuccess({ ...worktree(2, 'b', 'b'), notes: [] } as never, vars);
    options.onSuccess({ ...worktree(1, 'a', 'a'), develop: true, notes: [] } as never, vars);
    const list = qc.getQueryData<Array<Record<string, unknown>>>(keys.sessions())!;
    expect(list.map((s) => s.id)).toEqual([1, 2]);
    // The row's own extra fields survive the merge.
    expect(list[0]!.suggestion_run).toEqual({ status: 'done' });
  });
});

describe('DevelopScreen default-branch row (docs/design.md §59)', () => {
  const withBranch = (branch: string | null, cloneSessionId: number | null = null, extra: object = {}) => {
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [{ ...REPO, clone_branch: branch, clone_session_id: cloneSessionId, ...extra }];
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return [];
      throw new Error(`unexpected GET ${path}`);
    });
  };
  const cloneRow = () => container.querySelector('nav button[title="/r"]') as HTMLButtonElement | null;
  const click = (el: Element) =>
    act(async () => {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

  it('is the first row, has no Delete, and the empty text is not shown with it', async () => {
    sessions = [];
    withBranch('main');
    await mount();
    expect(cloneRow()).not.toBeNull();
    expect(container.textContent).not.toContain('No worktrees yet');
    expect(container.querySelector('button[aria-label^="Actions for"]')).toBeNull();
    // It is not opened by itself: no session yet, so no chat and no request.
    expect(chat()).toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('is not shown when the clone has no branch (detached), and the empty text comes back', async () => {
    sessions = [];
    withBranch(null);
    await mount();
    expect(cloneRow()).toBeNull();
    expect(container.textContent).toContain('No worktrees yet');
  });

  it('choosing it makes the session with clone: true, shows a loading text, then opens it', async () => {
    sessions = [];
    withBranch('main');
    let finish: (v: unknown) => void = () => {};
    apiPost.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    await mount();
    await click(cloneRow()!);
    expect(apiPost).toHaveBeenCalledWith('/api/repos/1/develop', { clone: true });
    expect(container.querySelector('main')!.textContent).toBe('Opening…');
    const made = { ...worktree(9, '', 'main'), worktree_path: '/r', worktree_mode: 'external' };
    sessions = [made]; // what the server lists from now on
    withBranch('main', 9);
    await act(async () => {
      finish({ ...made, notes: [] });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(chat()!.getAttribute('data-session')).toBe('9');
    expect(useAppStore.getState().developSessionId).toBe(9);
    // The session is the row now: one row of the clone, not two.
    expect(container.querySelectorAll('nav button[title="/r"]')).toHaveLength(1);
    // The row is named by the branch, with the clone's directory name under it; the header shows the branch once.
    expect(container.querySelector('nav button[title="/r"]')!.textContent).toBe('mainr');
    expect(container.querySelector('span[title="/r"]')!.textContent).toBe('main');
    expect(container.querySelector('span[title="Branch main"]')).toBeNull();
  });

  it('a failure is told in the middle, in words', async () => {
    sessions = [];
    withBranch('main');
    const { ApiError } = await import('../../api/client');
    apiPost.mockRejectedValue(new ApiError(400, 'x', undefined, undefined, undefined, undefined, 'detached_head'));
    await mount();
    await click(cloneRow()!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(container.querySelector('main [role="alert"]')!.textContent).toContain('HEAD is detached');
    expect(chat()).toBeNull();
  });

  it('an existing develop session of the clone is the row (once), and it opens like any worktree', async () => {
    sessions = [{ ...worktree(4, '', 'main'), worktree_path: '/r', worktree_mode: 'external' }];
    withBranch('main', 4);
    useAppStore.setState({ developSessionId: 4 });
    await mount();
    expect(container.querySelectorAll('nav button[title="/r"]')).toHaveLength(1);
    expect(chat()!.getAttribute('data-session')).toBe('4');
    expect(container.querySelector('button[aria-label^="Actions for"]')).toBeNull();
  });

  it('choosing the row twice sends one request; the second click does not turn the success into a failure', async () => {
    sessions = [];
    withBranch('main');
    let finish: (v: unknown) => void = () => {};
    apiPost.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    await mount();
    const row = cloneRow()!;
    expect(row.getAttribute('aria-busy')).toBeNull();
    await click(row);
    expect(cloneRow()!.getAttribute('aria-busy')).toBe('true');
    await click(cloneRow()!);
    await click(cloneRow()!);
    expect(apiPost).toHaveBeenCalledTimes(1);
    const made = { ...worktree(9, '', 'main'), worktree_path: '/r', worktree_mode: 'external' };
    sessions = [made];
    await act(async () => {
      finish({ ...made, notes: [] });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(container.querySelector('main [role="alert"]')).toBeNull();
    expect(chat()!.getAttribute('data-session')).toBe('9');
  });

  it('a creation that finishes after another worktree was chosen does not pull back to the clone row', async () => {
    sessions = [worktree(3, 'fix-login', 'noi/fix-login')];
    withBranch('main');
    let finish: (v: unknown) => void = () => {};
    apiPost.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    await mount();
    await click(cloneRow()!);
    expect(container.querySelector('main')!.textContent).toBe('Opening…');
    await click(container.querySelector('nav button[title="/d/serpiff/fix-login"]')!);
    expect(chat()!.getAttribute('data-session')).toBe('3');
    const made = { ...worktree(9, '', 'main'), worktree_path: '/r', worktree_mode: 'external' };
    sessions = [...sessions as object[], made];
    await act(async () => {
      finish({ ...made, notes: [] });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(chat()!.getAttribute('data-session')).toBe('3');
    expect(useAppStore.getState().developSessionId).toBe(3);
  });

  it('an open from outside while a creation is running wins, and the creation does not pull back', async () => {
    sessions = [worktree(3, 'fix-login', 'noi/fix-login')];
    withBranch('main');
    let finish: (v: unknown) => void = () => {};
    apiPost.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    await mount();
    await click(cloneRow()!);
    expect(container.querySelector('main')!.textContent).toBe('Opening…');
    await act(async () => {
      useAppStore.getState().openSessionInDevelop(3);
    });
    expect(chat()!.getAttribute('data-session')).toBe('3');
    const made = { ...worktree(9, '', 'main'), worktree_path: '/r', worktree_mode: 'external' };
    sessions = [...(sessions as object[]), made];
    await act(async () => {
      finish({ ...made, notes: [] });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(chat()!.getAttribute('data-session')).toBe('3');
    expect(useAppStore.getState().developSessionId).toBe(3);
  });

  it('choosing the clone row again after an open from outside makes the first creation count', async () => {
    sessions = [worktree(3, 'fix-login', 'noi/fix-login')];
    withBranch('main');
    let finish: (v: unknown) => void = () => {};
    let fail: (e: unknown) => void = () => {};
    // The open from outside also looks the opened worktree's PR up (answered at once; not the creation).
    apiPost.mockImplementation((path) =>
      path.endsWith('/branch-pr') ? Promise.resolve({ branch_pr: null }) : new Promise((resolve, reject) => ((finish = resolve), (fail = reject))),
    );
    await mount();
    await click(cloneRow()!);
    await act(async () => {
      useAppStore.getState().openSessionInDevelop(3);
    });
    await click(cloneRow()!);
    expect(apiPost.mock.calls.map(([path]) => path)).toEqual(['/api/repos/1/develop', '/api/sessions/3/branch-pr']);
    expect(container.querySelector('main')!.textContent).toBe('Opening…');
    const made = { ...worktree(9, '', 'main'), worktree_path: '/r', worktree_mode: 'external' };
    sessions = [...(sessions as object[]), made];
    await act(async () => {
      finish({ ...made, notes: [] });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(chat()!.getAttribute('data-session')).toBe('9');
    expect(useAppStore.getState().developSessionId).toBe(9);
    void fail;
  });

  it('the same, and the creation fails: the error is shown', async () => {
    sessions = [worktree(3, 'fix-login', 'noi/fix-login')];
    withBranch('main');
    let fail: (e: unknown) => void = () => {};
    apiPost.mockImplementation((path) => (path.endsWith('/branch-pr') ? Promise.resolve({ branch_pr: null }) : new Promise((_, reject) => (fail = reject))));
    await mount();
    await click(cloneRow()!);
    await act(async () => {
      useAppStore.getState().openSessionInDevelop(3);
    });
    await click(cloneRow()!);
    await act(async () => {
      fail(new Error('boom'));
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(container.querySelector('main [role="alert"]')).not.toBeNull();
  });

  it('an open from outside after a failed attempt shows that session and highlights it; the dialogs close', async () => {
    sessions = [worktree(3, 'fix-login', 'noi/fix-login')];
    withBranch('main');
    apiPost.mockRejectedValue(new Error('boom'));
    await mount();
    await click(cloneRow()!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(container.querySelector('main [role="alert"]')).not.toBeNull();
    await click(container.querySelector('nav button[aria-label="New worktree"]')!);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => {
      useAppStore.getState().openSessionInDevelop(3);
    });
    expect(container.querySelector('main [role="alert"]')).toBeNull();
    expect(chat()!.getAttribute('data-session')).toBe('3');
    expect(container.querySelector('nav button[title="/d/serpiff/fix-login"]')!.getAttribute('aria-current')).not.toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('a session not in the web cache yet (opened from outside) waits for the lists instead of showing the first row', async () => {
    sessions = [worktree(1, 'fix-login', 'noi/fix-login')];
    await mount();
    expect(chat()!.getAttribute('data-session')).toBe('1');
    let answer: (v: unknown) => void = () => {};
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO];
      if (path === '/api/sessions') return new Promise((resolve) => (answer = resolve));
      return [];
    });
    await act(async () => {
      void client.invalidateQueries({ queryKey: ['sessions'] });
      useAppStore.getState().openSessionInDevelop(9);
    });
    expect(chat()).toBeNull();
    expect(container.querySelector('main')!.textContent).toBe('Opening…');
    expect(useAppStore.getState().developSessionId).toBe(9);
    await act(async () => {
      answer([worktree(1, 'fix-login', 'noi/fix-login'), worktree(9, 'new', 'noi/new')]);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(chat()!.getAttribute('data-session')).toBe('9');
  });

  it('while opening and after a failure the list and the header are on the row being opened', async () => {
    sessions = [worktree(3, 'fix-login', 'noi/fix-login')];
    useAppStore.setState({ developSessionId: 3 });
    withBranch('trunk');
    apiPost.mockImplementation(() => new Promise(() => {}));
    await mount();
    expect(container.textContent).toContain('noi/fix-login');
    await click(cloneRow()!);
    expect(cloneRow()!.getAttribute('aria-busy')).toBe('true');
    expect(container.querySelector('button[title="/d/serpiff/fix-login"]')!.getAttribute('aria-current')).toBeNull();
    // The header names the row being opened.
    expect(container.querySelector('span[title="/r"]')!.textContent).toBe('trunk');
  });

  it('words a 409 with the other session', async () => {
    sessions = [];
    withBranch('feature');
    const { ApiError } = await import('../../api/client');
    apiPost.mockRejectedValueOnce(new ApiError(409, 'a session already exists', 7));
    await mount();
    await click(cloneRow()!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(container.querySelector('main [role="alert"]')!.textContent).toBe("A session for this worktree's branch already exists.");
  });

  it('the row of a clone that is gone can be deleted, and a live clone\'s cannot', async () => {
    sessions = [{ ...worktree(4, '', 'main'), worktree_path: '/r', worktree_mode: 'external' }];
    withBranch(null, 4, { clone_missing: true });
    await mount();
    expect(container.querySelector('nav button[title="/r"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label^="Actions for"]')).not.toBeNull();
  });
});

describe('DevelopScreen with several chats in a worktree (docs/design.md §59)', () => {
  const click = (el: Element) =>
    act(async () => {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

  beforeEach(() => {
    chats = [
      { session_id: 1, chat_id: 11, title: 'Fix the login bug', claude: null },
      { session_id: 1, chat_id: 12, title: '', claude: 'busy' },
      { session_id: 2, chat_id: 21, title: '', claude: null },
    ];
  });

  it('opens the chat of the row: the first one by default, a picked one is remembered with its chat', async () => {
    await mount();
    expect(chat()!.getAttribute('data-chat')).toBe('11');
    expect(useAppStore.getState().developChatId).toBe(11);
    const rows = [...container.querySelectorAll('nav button[title$="/d/serpiff/fix-login"]')];
    expect(rows).toHaveLength(2);
    await click(rows[1]!);
    expect(chat()!.getAttribute('data-session')).toBe('1');
    expect(chat()!.getAttribute('data-chat')).toBe('12');
    expect(useAppStore.getState().developChatId).toBe(12);
    // Choosing the other worktree is its own first chat.
    await click(container.querySelector('nav button[title="/d/serpiff/i55-callers"]')!);
    expect(chat()!.getAttribute('data-chat')).toBe('21');
    expect(useAppStore.getState().developChatId).toBe(21);
  });

  it('comes back to the remembered chat; a chat that is gone moves on to the first chat of the worktree', async () => {
    useAppStore.setState({ developSessionId: 1, developChatId: 12 });
    await mount();
    expect(chat()!.getAttribute('data-chat')).toBe('12');
    await act(async () => {
      useAppStore.setState({ developSessionId: 1, developChatId: 99 });
      await client.invalidateQueries({ queryKey: ['develop', 'status'] });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(chat()!.getAttribute('data-chat')).toBe('11');
    expect(useAppStore.getState().developChatId).toBe(11);
  });

  it('+ adds a chat, reads the list again and opens the new chat', async () => {
    await mount();
    apiPost.mockImplementation(async (path) => {
      if (path === '/api/sessions/2/claude/chats') {
        chats = [...chats, { session_id: 2, chat_id: 22, title: '', claude: null }];
        return { chat_id: 22 };
      }
      throw new Error(`unexpected POST ${path}`);
    });
    await click(container.querySelector('nav button[aria-label="New session in i55-callers"]')!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/2/claude/chats', undefined);
    expect(chat()!.getAttribute('data-session')).toBe('2');
    expect(chat()!.getAttribute('data-chat')).toBe('22');
    expect(useAppStore.getState().developChatId).toBe(22);
    // Now 2 chats: the second line is the chat's name.
    expect(container.querySelectorAll('nav button[title$="/d/serpiff/i55-callers"]')).toHaveLength(2);
  });

  it('Close session closes the chat and, when it was the open one, moves on to the first chat of the worktree', async () => {
    useAppStore.setState({ developSessionId: 1, developChatId: 12 });
    await mount();
    apiDelete.mockImplementation(async (path) => {
      expect(path).toBe('/api/sessions/1/claude/chats/12');
      chats = chats.filter((c) => c.chat_id !== 12);
      return undefined;
    });
    await click(container.querySelectorAll('nav button[aria-label="Actions for fix-login"]')[1]!);
    const item = [...document.querySelectorAll('[role="menuitem"]')].find((i) => i.textContent === 'Close session')!;
    await click(item);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(chat()!.getAttribute('data-chat')).toBe('11');
    expect(useAppStore.getState().developChatId).toBe(11);
    expect(container.querySelectorAll('nav button[title$="/d/serpiff/fix-login"]')).toHaveLength(1);
  });

  it('keeps the draft key of a chat the same once its row has appeared, after going to another worktree and back (§66)', async () => {
    chats = [];
    await mount();
    expect(chat()!.getAttribute('data-draft')).toBe('1:');
    chats = [{ session_id: 1, chat_id: 11, title: '', claude: null }];
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['develop', 'status'] });
      await new Promise((r) => setTimeout(r, 20));
    });
    // Still the connection without `chat`, but the draft is under the row's chat.
    expect(chat()!.getAttribute('data-chat')).toBe('');
    expect(chat()!.getAttribute('data-draft')).toBe('1:11');
    await click(container.querySelector('nav button[title="/d/serpiff/i55-callers"]')!);
    expect(chat()!.getAttribute('data-draft')).toBe('2:');
    await click(container.querySelector('nav button[title="/d/serpiff/fix-login"]')!);
    // Connected by its own id now: the same key as before.
    expect(chat()!.getAttribute('data-chat')).toBe('11');
    expect(chat()!.getAttribute('data-draft')).toBe('1:11');
  });

  it('does not mark a chat with no row as the default one for the draft (§66)', async () => {
    chats = [];
    await mount();
    expect(chat()!.getAttribute('data-draft')).toBe('1:');
    expect(chat()!.getAttribute('data-default')).toBe('false');
  });

  it('marks only the first chat of a worktree as the default one for the draft (§66)', async () => {
    chats = [
      { session_id: 1, chat_id: 11, title: '', claude: null },
      { session_id: 1, chat_id: 12, title: '', claude: null },
    ];
    await mount();
    expect(chat()!.getAttribute('data-draft')).toBe('1:11');
    expect(chat()!.getAttribute('data-default')).toBe('true');
    await click(container.querySelectorAll('nav button[title$="/d/serpiff/fix-login"]')[1]!);
    expect(chat()!.getAttribute('data-draft')).toBe('1:12');
    expect(chat()!.getAttribute('data-default')).toBe('false');
  });

  it('a worktree with no chat saved is one row, connected without chat', async () => {
    chats = [];
    await mount();
    expect(chat()!.getAttribute('data-session')).toBe('1');
    expect(chat()!.getAttribute('data-chat')).toBe('');
  });

  it('a session first opened without a chat row keeps its connection when its default chat appears (what is typed stays)', async () => {
    chats = [];
    await mount();
    const el = chat()!;
    expect(el.getAttribute('data-chat')).toBe('');
    chats = [{ session_id: 1, chat_id: 11, title: '', claude: null }];
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['develop', 'status'] });
      await new Promise((r) => setTimeout(r, 20));
    });
    // The same element: not mounted again, and still without `chat`.
    expect(chat()).toBe(el);
    expect(el.getAttribute('data-chat')).toBe('');
    // A chat added to it is another connection; going to another worktree drops the exception.
    chats = [...chats, { session_id: 1, chat_id: 12, title: '', claude: null }, { session_id: 2, chat_id: 21, title: '', claude: null }];
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['develop', 'status'] });
      await new Promise((r) => setTimeout(r, 20));
    });
    await click(container.querySelectorAll('nav button[title$="/d/serpiff/fix-login"]')[1]!);
    expect(chat()!.getAttribute('data-chat')).toBe('12');
    await click(container.querySelector('nav button[title="/d/serpiff/i55-callers"]')!);
    await click(container.querySelectorAll('nav button[title$="/d/serpiff/fix-login"]')[0]!);
    expect(chat()!.getAttribute('data-chat')).toBe('11');
  });

  it('a failed read of the chats does not correct the choice', async () => {
    useAppStore.setState({ developSessionId: 1, developChatId: 12 });
    await mount();
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO];
      if (path === '/api/sessions') return sessions;
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      throw new Error('down');
    });
    await act(async () => {
      useAppStore.setState({ developSessionId: 1, developChatId: 99 });
      await client.invalidateQueries({ queryKey: ['develop', 'status'] });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(useAppStore.getState().developChatId).toBe(99);
  });

  it('+ shows it is sending, sends once, and does not pull the reader back from a row chosen meanwhile', async () => {
    await mount();
    let answer: (v: unknown) => void = () => {};
    // Choosing a row also looks its branch's PR up (§59 「ブランチの PR の印」): answered at once, not the chat's.
    apiPost.mockImplementation((path) =>
      path.endsWith('/branch-pr') ? Promise.resolve({ branch_pr: null }) : new Promise((resolve) => (answer = resolve)),
    );
    const add = () => container.querySelector('nav button[aria-label="New session in i55-callers"]')!;
    await click(add());
    await click(add());
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(add().getAttribute('aria-busy')).toBe('true');
    await click(container.querySelectorAll('nav button[title$="/d/serpiff/fix-login"]')[1]!);
    chats = [...chats, { session_id: 2, chat_id: 22, title: '', claude: null }];
    await act(async () => {
      answer({ chat_id: 22 });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(chat()!.getAttribute('data-session')).toBe('1');
    expect(chat()!.getAttribute('data-chat')).toBe('12');
    expect(add().getAttribute('aria-busy')).toBeNull();
  });

  it('Close session: the last chat of a worktree ends its conversation and the row stays, a chat that is gone says nothing', async () => {
    const { ApiError } = await import('../../api/client');
    chats = [
      { session_id: 1, chat_id: 11, title: 'Fix the login bug', claude: null },
      { session_id: 2, chat_id: 21, title: '', claude: null },
    ];
    await mount();
    const close = async () => {
      await click(container.querySelectorAll('nav button[aria-label="Actions for fix-login"]')[0]!);
      await click([...document.querySelectorAll('[role="menuitem"]')].find((i) => i.textContent === 'Close session')!);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    };
    useAppStore.setState({ toasts: [] });
    // The server answers 204 and keeps the row (the conversation is ended, the title emptied).
    const before = chat()!;
    apiDelete.mockImplementationOnce(async () => {
      chats = chats.map((c) => (c.chat_id === 11 ? { ...c, title: '' } : c));
      return undefined;
    });
    await close();
    // The same element: no remount, no new connection.
    expect(chat()).toBe(before);
    expect(apiDelete).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().toasts).toEqual([]);
    expect(chat()!.getAttribute('data-session')).toBe('1');
    expect(chat()!.getAttribute('data-chat')).toBe('11');
    expect(container.querySelectorAll('nav button[aria-label="Actions for fix-login"]')).toHaveLength(1);
    apiDelete.mockRejectedValueOnce(new ApiError(404, 'no such chat in this session', undefined, undefined, undefined, undefined, 'no_such_chat'));
    await close();
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('Close session on the last chat of a worktree that is not the one on screen leaves the selection alone', async () => {
    chats = [
      { session_id: 1, chat_id: 11, title: 'Fix the login bug', claude: null },
      { session_id: 2, chat_id: 21, title: '', claude: null },
    ];
    await mount();
    await click(container.querySelector('nav button[title="/d/serpiff/i55-callers"]')!);
    expect(chat()!.getAttribute('data-session')).toBe('2');
    apiDelete.mockImplementationOnce(async () => {
      chats = chats.map((c) => (c.chat_id === 11 ? { ...c, title: '' } : c));
      return undefined;
    });
    await click(container.querySelectorAll('nav button[aria-label="Actions for fix-login"]')[0]!);
    await click([...document.querySelectorAll('[role="menuitem"]')].find((i) => i.textContent === 'Close session')!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(apiDelete).toHaveBeenCalledTimes(1);
    expect(chat()!.getAttribute('data-session')).toBe('2');
    expect(chat()!.getAttribute('data-chat')).toBe('21');
    expect(useAppStore.getState().developChatId).toBe(21);
  });

  const rowsOf = (dir: string) => [...container.querySelectorAll(`nav button[title$="/d/serpiff/${dir}"]`)];

  it('opened without a chat row, the default chat closed from its other chat: the screen moves to the other, and stays put when it is the other that is open', async () => {
    chats = [];
    await mount();
    const bare = chat()!;
    apiPost.mockImplementation(async () => {
      chats = [
        { session_id: 1, chat_id: 11, title: '', claude: null },
        { session_id: 1, chat_id: 12, title: '', claude: null },
      ];
      return { chat_id: 12 };
    });
    await click(container.querySelector('nav button[aria-label="New session in fix-login"]')!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(chat()!.getAttribute('data-chat')).toBe('12');
    // Back on the default chat: the connection that had no `chat` again.
    await click(rowsOf('fix-login')[0]!);
    expect(chat()!.getAttribute('data-chat')).toBe('');
    apiDelete.mockImplementation(async (path) => {
      chats = chats.filter((c) => `/api/sessions/${c.session_id}/claude/chats/${c.chat_id}` !== path);
      return undefined;
    });
    const closeFirst = async (index: number) => {
      await click(container.querySelectorAll('nav button[aria-label="Actions for fix-login"]')[index]!);
      await click([...document.querySelectorAll('[role="menuitem"]')].find((i) => i.textContent === 'Close session')!);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    };
    await closeFirst(0);
    // The chat that was open is gone: the other one, by its id (not the closed screen).
    expect(chat()!.getAttribute('data-chat')).toBe('12');
    expect(chat()).not.toBe(bare);
  });

  it('closing the default chat while another is open does not connect the open one again', async () => {
    chats = [];
    await mount();
    apiPost.mockImplementation(async () => {
      chats = [
        { session_id: 1, chat_id: 11, title: '', claude: null },
        { session_id: 1, chat_id: 12, title: '', claude: null },
      ];
      return { chat_id: 12 };
    });
    await click(container.querySelector('nav button[aria-label="New session in fix-login"]')!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const el = chat()!;
    expect(el.getAttribute('data-chat')).toBe('12');
    apiDelete.mockImplementation(async () => {
      chats = chats.filter((c) => c.chat_id !== 11);
      return undefined;
    });
    await click(container.querySelectorAll('nav button[aria-label="Actions for fix-login"]')[0]!);
    await click([...document.querySelectorAll('[role="menuitem"]')].find((i) => i.textContent === 'Close session')!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(chat()).toBe(el);
    expect(el.getAttribute('data-chat')).toBe('12');
  });

  it('the add-session button of another worktree counts as a pick: the first one\'s chat is not opened', async () => {
    await mount();
    const answers: Record<string, (v: unknown) => void> = {};
    apiPost.mockImplementation((path) => new Promise((resolve) => (answers[path] = resolve)));
    await click(container.querySelector('nav button[aria-label="New session in fix-login"]')!);
    await click(container.querySelector('nav button[aria-label="New session in i55-callers"]')!);
    chats = [...chats, { session_id: 1, chat_id: 13, title: '', claude: null }, { session_id: 2, chat_id: 22, title: '', claude: null }];
    await act(async () => {
      answers['/api/sessions/1/claude/chats']!({ chat_id: 13 });
      answers['/api/sessions/2/claude/chats']!({ chat_id: 22 });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(chat()!.getAttribute('data-session')).toBe('2');
    expect(chat()!.getAttribute('data-chat')).toBe('22');
  });

  it('the chat just made stays chosen when reading the list again fails', async () => {
    await mount();
    apiPost.mockImplementation(async () => {
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/repos') return [REPO];
        if (path === '/api/sessions') return sessions;
        if (path === '/api/claude/usage') return { windows: [], received_at: null };
        throw new Error('down');
      });
      return { chat_id: 12 };
    });
    await click(container.querySelector('nav button[aria-label="New session in fix-login"]')!);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(useAppStore.getState().developChatId).toBe(12);
  });

  it('Close session sends once while it is answered, and the menu button shows it', async () => {
    useAppStore.setState({ developSessionId: 1, developChatId: 11 });
    await mount();
    let answer: () => void = () => {};
    apiDelete.mockImplementation(() => new Promise<void>((resolve) => (answer = resolve)));
    const menu = () => container.querySelectorAll('nav button[aria-label="Actions for fix-login"]')[1]!;
    const closeItem = () => [...document.querySelectorAll('[role="menuitem"]')].find((i) => i.textContent === 'Close session')!;
    await click(menu());
    await click(closeItem());
    expect(menu().getAttribute('aria-busy')).toBe('true');
    await click(menu());
    await click(closeItem());
    expect(apiDelete).toHaveBeenCalledTimes(1);
    chats = chats.filter((c) => c.chat_id !== 12);
    await act(async () => {
      answer();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(apiDelete).toHaveBeenCalledTimes(1);
    expect(rowsOf('fix-login')).toHaveLength(1);
  });
});

describe('DevelopScreen PR badge (docs/design.md §59 「ブランチの PR の印」)', () => {
  const header = () => container.querySelector('a[data-state]');
  const branchPrPosts = () => apiPost.mock.calls.filter(([path]) => String(path).endsWith('/branch-pr'));

  beforeEach(() => {
    openExternal.mockReset();
    apiPost.mockImplementation(async (path) => {
      if (String(path).endsWith('/branch-pr')) {
        // The server keeps it: the list read again after the answer has it too.
        const branch_pr = { number: 7, title: 'Seven', state: 'draft', head_sha: null };
        sessions = (sessions as Array<{ id: number }>).map((x) => (String(path).includes(`/sessions/${x.id}/`) ? { ...x, branch_pr } : x));
        return { branch_pr };
      }
      throw new Error(`unexpected POST ${path}`);
    });
  });

  it('the header has the badge as a link that opens the PR on GitHub with openExternal', async () => {
    sessions = [{ ...(worktree(1, 'fix-login', 'noi/fix-login') as object), branch_pr: { number: 1131, title: 'Fix login', state: 'open', head_sha: null } }];
    await mount();
    const link = header()!;
    expect(link.getAttribute('href')).toBe('https://github.com/noi/serpiff/pull/1131');
    expect(link.getAttribute('aria-label')).toBe('#1131 Fix login (Open)');
    await act(async () => {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(openExternal).toHaveBeenCalledWith('https://github.com/noi/serpiff/pull/1131', false);
  });

  it('choosing a row asks for its PR once, writes the answer into the list and shows nothing when it fails', async () => {
    await mount();
    expect(branchPrPosts()).toHaveLength(0);
    await act(async () => {
      container.querySelector('nav button[title="/d/serpiff/i55-callers"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(branchPrPosts().map(([path]) => path)).toEqual(['/api/sessions/2/branch-pr']);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(header()!.getAttribute('aria-label')).toBe('#7 Seven (Draft)');
    // A failure is not shown: the badge stays.
    apiPost.mockImplementation(async () => {
      throw new Error('502');
    });
    await act(async () => {
      container.querySelector('nav button[title="/d/serpiff/fix-login"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it('the header\'s mark of a draft pull_request session is the draft\'s', async () => {
    sessions = [{ ...(worktree(1, 'p5', 'x') as object), kind: { type: 'pull_request', number: 5 }, title: 'Five', pr_state: 'open', pr_draft: true }];
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    expect(header()!.getAttribute('data-state')).toBe('draft');
    expect(header()!.getAttribute('aria-label')).toBe('#5 Five (Draft)');
  });

  it('an adopted pull request is not asked for, and its `#N` is the header\'s link', async () => {
    sessions = [{ ...(worktree(1, 'p5', 'x') as object), kind: { type: 'pull_request', number: 5 }, title: 'Five', pr_state: 'merged' }, worktree(2, 'b', 'noi/b')];
    useAppStore.setState({ developSessionId: 2 });
    await mount();
    await act(async () => {
      container.querySelector('nav button[title="/d/serpiff/p5"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(branchPrPosts().filter(([path]) => String(path).includes('/sessions/1/'))).toHaveLength(0);
    expect(header()!.getAttribute('href')).toBe('https://github.com/noi/serpiff/pull/5');
    expect(header()!.getAttribute('aria-label')).toBe('#5 Five (Merged)');
  });

  it('choosing a clone row with no session asks for the PR once, after the session is made', async () => {
    sessions = [];
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [{ ...REPO, clone_branch: 'noi/x' }];
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return [];
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      throw new Error(`unexpected GET ${path}`);
    });
    apiPost.mockImplementation(async (path) => {
      if (path === '/api/repos/1/develop') return { ...worktree(9, 'serpiff', 'noi/x'), branch_pr: null };
      return { branch_pr: null };
    });
    await mount();
    await act(async () => {
      container.querySelector('nav button[title="/r"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(apiPost.mock.calls.map(([path]) => path)).toEqual(['/api/repos/1/develop', '/api/sessions/9/branch-pr']);
  });

  it('the clone row\'s badge is right of its name in the header (no branch field), and not shown when the clone is on another branch', async () => {
    const stored = { number: 41, title: 'Clone PR', state: 'open' };
    const clone = { ...(worktree(1, 'serpiff', 'noi/x') as object), worktree_path: '/r', branch_pr: stored };
    const setup = async (cloneBranch: string) => {
      sessions = [clone];
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/repos') return [{ ...REPO, clone_branch: cloneBranch, clone_session_id: 1 }];
        if (path === '/api/sessions') return sessions;
        if (path === '/api/develop/status') return [];
        if (path === '/api/claude/usage') return { windows: [], received_at: null };
        throw new Error(`unexpected GET ${path}`);
      });
      await mount();
    };
    await setup('noi/x');
    const link = container.querySelector('a[data-state]')!;
    expect(link.getAttribute('aria-label')).toBe('#41 Clone PR (Open)');
    expect(link.previousElementSibling!.textContent).toBe('noi/x');
    expect(container.querySelector('[title^="Branch "]')).toBeNull();
    // In the list it is on the 1st line, right of the name.
    expect(container.querySelector('nav button[title="/r"]')!.firstElementChild!.querySelector('[data-state]')).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await setup('main');
    expect(container.querySelector('[data-state]')).toBeNull();
  });
});

describe('DevelopScreen clone branch switched under the chosen row (Issue #1512)', () => {
  const stored = { number: 41, title: 'Clone PR', state: 'open', head_sha: null };
  let cloneBranch: string;
  let clone: Record<string, unknown>;
  const lookups = () => apiPost.mock.calls.filter(([path]) => path === '/api/sessions/1/branch-pr').length;
  const settle = () => act(async () => new Promise((r) => setTimeout(r, 10)));
  const badge = () => container.querySelector('a[data-state]')?.getAttribute('aria-label') ?? null;

  beforeEach(() => {
    cloneBranch = 'noi/x';
    clone = { ...(worktree(1, 'serpiff', 'noi/x') as object), worktree_path: '/r', branch_pr: stored, branch_pr_branch: 'noi/x' };
    sessions = [];
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [{ ...REPO, clone_branch: cloneBranch, clone_session_id: 1 }];
      if (path === '/api/sessions') return [clone, worktree(2, 'i55-callers', 'noi/i55')];
      if (path === '/api/develop/status') return [];
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      throw new Error(`unexpected GET ${path}`);
    });
    // The server answers with what it has stored for the clone: the lookup on the branch the clone is on now.
    apiPost.mockImplementation(async (path) => {
      if (path !== '/api/sessions/1/branch-pr') return { branch_pr: null, branch_pr_branch: null };
      if (cloneBranch === 'noi/y') clone = { ...clone, branch_pr: { ...stored, number: 42, title: 'Y PR' }, branch_pr_branch: 'noi/y' };
      return { branch_pr: clone.branch_pr, branch_pr_branch: clone.branch_pr_branch };
    });
  });

  const click = (title: string) =>
    act(async () => {
      container.querySelector(`nav button[title="${title}"]`)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

  it('hides the badge when the clone switches, looks the PR up once on the new branch, and shows the new PR', async () => {
    await mount();
    await click('/r');
    // The mutation's success handler (setQueryData → re-render) can take more than one settle() turn
    // to land, so wait for the badge itself rather than a fixed number of turns.
    await vi.waitFor(() => expect(badge()).toBe('#41 Clone PR (Open)'));
    expect(lookups()).toBe(1);
    cloneBranch = 'noi/y';
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['repos'] });
    });
    await vi.waitFor(() => expect(badge()).toBe('#42 Y PR (Open)'));
    expect(lookups()).toBe(2);
    // Nothing more once it matches.
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['repos'] });
    });
    await settle();
    expect(lookups()).toBe(2);
  });

  it('choosing rows again looks up only what choosing does', async () => {
    await mount();
    await click('/r');
    await click('/d/serpiff/i55-callers');
    await click('/r');
    await settle();
    expect(lookups()).toBe(2);
    expect(apiPost.mock.calls.filter(([path]) => path === '/api/sessions/2/branch-pr')).toHaveLength(1);
  });

  it('a screen that comes back with the clone chosen on another branch than looked up looks it up once; a matching one does not', async () => {
    await mount();
    await click('/r');
    await settle();
    expect(lookups()).toBe(1);
    act(() => root.unmount());
    root = createRoot(container);
    await mount();
    await settle();
    expect(lookups()).toBe(1);
    act(() => root.unmount());
    root = createRoot(container);
    cloneBranch = 'noi/y';
    await mount();
    await settle();
    expect(lookups()).toBe(2);
    expect(badge()).toBe('#42 Y PR (Open)');
  });
});

describe('refreshBranchPrMutationOptions', () => {
  it('writes the answer into the list only when the row exists and the value differs', async () => {
    const { refreshBranchPrMutationOptions, keys } = await import('../../api/queries');
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'setQueryData');
    const options = refreshBranchPrMutationOptions(qc);
    const prA = { number: 1, title: 'A', state: 'open' };
    apiPost.mockResolvedValue({ branch_pr: prA });
    // No list, then no row: nothing written.
    await options.mutationFn({ sessionId: 1 });
    qc.setQueryData(keys.sessions(), [{ ...(worktree(2, 'b', 'b') as object), id: 2, branch_pr: null }]);
    spy.mockClear();
    await options.mutationFn({ sessionId: 1 });
    expect(spy).not.toHaveBeenCalled();
    // The row, with another value: written. The same value: not.
    await options.mutationFn({ sessionId: 2 });
    expect(spy).toHaveBeenCalledTimes(1);
    expect((qc.getQueryData(keys.sessions()) as Array<{ branch_pr: unknown }>)[0]!.branch_pr).toEqual(prA);
    spy.mockClear();
    await options.mutationFn({ sessionId: 2 });
    expect(spy).not.toHaveBeenCalled();
  });
});

// Issue #1167 (docs/design.md §68): the right rail and panels, the header's merge entrance, the refresh on a moved pull request.
describe('DevelopScreen pull request panels', () => {
  const HEAD = 'a'.repeat(40);
  const withPr = (id: number, pr: unknown) => ({ ...(worktree(id, `wt${id}`, `noi/wt${id}`) as object), id, branch_pr: pr });
  const open = { number: 5, title: 'Add it', state: 'open', head_sha: HEAD };
  const panels = () => container.querySelector<HTMLElement>('[data-testid="panels"]');
  const rail = () => container.querySelector<HTMLElement>('[data-sidebar-rail]');
  const pair = () => container.querySelector<HTMLElement>('[data-sidebar-rail]')?.previousElementSibling as HTMLElement | null;
  const settle = () => act(async () => new Promise((r) => setTimeout(r, 10)));
  const mergeButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Merge"], button[aria-label="Merged"], button[aria-label="Closed"]');

  beforeEach(() => {
    apiPost.mockImplementation(async (path) => (path.endsWith('/branch-pr') ? { branch_pr: open } : undefined));
    useAppStore.setState({
      developSessionId: 1,
      developPanel: null,
      developLastPanel: 'reviewers',
      developPanelWidth: 360,
      developPanelAvailable: false,
      developDeleteRequest: null,
      mergeSessionId: null,
      conversationDialogOpen: false,
      checkDialogRunId: null,
      windowWidth: 1920,
    });
  });

  it('draws no rail and no merge button for a worktree with no pull request, and leaves the saved panel alone', async () => {
    useAppStore.setState({ developPanel: 'checks' });
    await mount();
    expect(rail()).toBeNull();
    expect(panels()).toBeNull();
    expect(mergeButton()).toBeNull();
    expect(useAppStore.getState().developPanel).toBe('checks');
    expect(useAppStore.getState().developPanelAvailable).toBe(false);
  });

  it('draws no rail for a pull request whose head is not recorded yet (the server has no target for it)', async () => {
    sessions = [withPr(1, { ...open, head_sha: null })];
    await mount();
    expect(rail()).toBeNull();
    expect(mergeButton()).toBeNull();
  });

  it('draws the rail and mounts the panels for the open worktree\'s pull request, closed on a fresh install', async () => {
    sessions = [withPr(1, open), worktree(2, 'plain', 'plain')];
    await mount();
    expect(rail()).not.toBeNull();
    expect(panels()!.getAttribute('data-session')).toBe('1');
    expect(panels()!.getAttribute('data-rail')).toBe('host');
    expect(pair()!.className).toMatch(/hidden/);
    expect(useAppStore.getState().developPanelAvailable).toBe(true);
    // The rail goes with a worktree that has none, and comes back.
    const pick = (dir: string) =>
      act(async () => {
        container.querySelector(`button[title="/d/serpiff/${dir}"]`)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    await pick('plain');
    expect(rail()).toBeNull();
    expect(panels()).toBeNull();
    expect(useAppStore.getState().developPanelAvailable).toBe(false);
    await pick('wt1');
    expect(rail()).not.toBeNull();
  });

  it('keeps the rail for a closed or merged pull request, and for an adopted pull request session', async () => {
    sessions = [withPr(1, { ...open, state: 'merged' })];
    await mount();
    expect(rail()).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    sessions = [{ ...(worktree(1, 'wt1', 'wt1') as object), kind: { type: 'pull_request', number: 9 }, pr_state: 'closed', title: 'PR' }];
    await mount();
    expect(rail()).not.toBeNull();
  });

  const PANEL_SEPARATOR = '[role="separator"][aria-label="Resize the pull request panel"]';
  const dragPanel = (type: string, x: number) => {
    const el = container.querySelector<HTMLElement>(PANEL_SEPARATOR)!;
    el.setPointerCapture = () => {};
    el.hasPointerCapture = () => false;
    el.releasePointerCapture = () => {};
    return act(async () => {
      el.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, button: 0, pointerId: 1 }));
    });
  };

  it('shows the saved panel docked beside the chat when the chat keeps 400px, as a card (with the resizer) when it does not', async () => {
    sessions = [withPr(1, open)];
    useAppStore.setState({ developPanel: 'conversation', developPanelWidth: 360 });
    // 260 (the list) + 360 (the panel) + 40 (the rail) + 400 (the chat) = 1060.
    useAppStore.setState({ windowWidth: 1060 });
    await mount();
    expect(pair()!.hasAttribute('data-sidebar-card')).toBe(false);
    expect(pair()!.className).not.toMatch(/hidden/);
    expect(container.querySelector(PANEL_SEPARATOR)).not.toBeNull();
    await act(async () => useAppStore.setState({ windowWidth: 1059 }));
    expect(pair()!.hasAttribute('data-sidebar-card')).toBe(true);
    expect(container.querySelector(PANEL_SEPARATOR)).not.toBeNull();
  });

  it('the panel resizer\'s upper limit is the width that leaves the chat 400px, never above 600; as a card it is 600', async () => {
    sessions = [withPr(1, open)];
    useAppStore.setState({ developPanel: 'checks', windowWidth: 1200 });
    await mount();
    // 1200 - 260 - 40 - 400 = 500
    expect(container.querySelector(PANEL_SEPARATOR)!.getAttribute('aria-valuemax')).toBe('500');
    await act(async () => useAppStore.setState({ windowWidth: 3000 }));
    expect(container.querySelector(PANEL_SEPARATOR)!.getAttribute('aria-valuemax')).toBe('600');
    await act(async () => useAppStore.setState({ windowWidth: 800, developPanelWidth: 360 }));
    expect(pair()!.hasAttribute('data-sidebar-card')).toBe(true);
    expect(container.querySelector(PANEL_SEPARATOR)!.getAttribute('aria-valuemax')).toBe('600');
  });

  it('on the card, ← → and a drag change the saved width up to 600, the form is held during the drag and judged again on release', async () => {
    sessions = [withPr(1, open)];
    // The list 260 + the rail 40 + the chat 400 leave 300 for the panel in 1000px: a 360px panel is a card.
    useAppStore.setState({ developPanel: 'checks', windowWidth: 1000, developPanelWidth: 360 });
    await mount();
    expect(pair()!.hasAttribute('data-sidebar-card')).toBe(true);
    await act(async () => {
      container.querySelector(PANEL_SEPARATOR)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(useAppStore.getState().developPanelWidth).toBe(376);
    // Dragging left widens it, past the docked limit, up to 600.
    await dragPanel('pointerdown', 500);
    await dragPanel('pointermove', 100);
    expect(useAppStore.getState().developPanelWidth).toBe(600);
    expect(container.querySelector(PANEL_SEPARATOR)!.getAttribute('aria-valuemax')).toBe('600');
    // Back to 276 (room for the chat: 1000 - 260 - 40 - 276 = 424): it would dock now, but the form is held until release.
    await dragPanel('pointermove', 600);
    expect(useAppStore.getState().developPanelWidth).toBe(276);
    expect(useAppStore.getState().developPanelDragForm).toBe('card');
    expect(pair()!.hasAttribute('data-sidebar-card')).toBe(true);
    await dragPanel('pointerup', 600);
    expect(useAppStore.getState().developPanelDragForm).toBeNull();
    expect(pair()!.hasAttribute('data-sidebar-card')).toBe(false);
  });

  it('releasing a card drag at a width that leaves the chat too little keeps the card', async () => {
    sessions = [withPr(1, open)];
    useAppStore.setState({ developPanel: 'checks', windowWidth: 1000, developPanelWidth: 360 });
    await mount();
    await dragPanel('pointerdown', 500);
    await dragPanel('pointermove', 400);
    await dragPanel('pointerup', 400);
    expect(useAppStore.getState().developPanelWidth).toBe(460);
    expect(pair()!.hasAttribute('data-sidebar-card')).toBe(true);
  });

  it('on the card, → narrowing to a dockable width docks at once (decided per press)', async () => {
    sessions = [withPr(1, open)];
    // 1000 - 260 - 40 - 400 = 300 is the docked limit; 312 is a card, one → press (-16) is 296: docked.
    useAppStore.setState({ developPanel: 'checks', windowWidth: 1000, developPanelWidth: 312 });
    await mount();
    expect(pair()!.hasAttribute('data-sidebar-card')).toBe(true);
    await act(async () => {
      container.querySelector(PANEL_SEPARATOR)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(useAppStore.getState().developPanelWidth).toBe(296);
    expect(pair()!.hasAttribute('data-sidebar-card')).toBe(false);
  });

  it('a large left drag from the docked form stops at the docked limit and stays docked', async () => {
    sessions = [withPr(1, open)];
    useAppStore.setState({ developPanel: 'checks', windowWidth: 1200, developPanelWidth: 360 });
    await mount();
    expect(pair()!.hasAttribute('data-sidebar-card')).toBe(false);
    await dragPanel('pointerdown', 500);
    await dragPanel('pointermove', 0);
    expect(useAppStore.getState().developPanelWidth).toBe(500);
    expect(pair()!.hasAttribute('data-sidebar-card')).toBe(false);
    await dragPanel('pointerup', 0);
    expect(pair()!.hasAttribute('data-sidebar-card')).toBe(false);
  });

  it('closing the card with Esc during a drag resets the held form', async () => {
    sessions = [withPr(1, open)];
    useAppStore.setState({ developPanel: 'checks', windowWidth: 1000, developPanelWidth: 360 });
    await mount();
    await dragPanel('pointerdown', 500);
    expect(useAppStore.getState().developPanelDragForm).toBe('card');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useAppStore.getState().developPanel).toBeNull();
    expect(useAppStore.getState().developPanelDragForm).toBeNull();
  });

  it('Esc closes the card and leaves a docked panel', async () => {
    sessions = [withPr(1, open)];
    useAppStore.setState({ developPanel: 'checks', windowWidth: 3000 });
    await mount();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useAppStore.getState().developPanel).toBe('checks');
    await act(async () => useAppStore.setState({ windowWidth: 900 }));
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useAppStore.getState().developPanel).toBeNull();
    expect(useAppStore.getState().developLastPanel).toBe('reviewers');
  });

  it('puts the Merge button at the header\'s right end; a draft is Merge too, merged and closed say so', async () => {
    for (const [state, label] of [
      ['open', 'Merge'],
      ['draft', 'Merge'],
      ['merged', 'Merged'],
      ['closed', 'Closed'],
    ] as const) {
      sessions = [withPr(1, { ...open, state })];
      await mount();
      expect(mergeButton()!.getAttribute('aria-label')).toBe(label);
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  it('pressing Merge opens the merge dialog for that session', async () => {
    sessions = [withPr(1, open), worktree(2, 'plain', 'plain')];
    await mount();
    await act(async () => mergeButton()!.click());
    expect(useAppStore.getState().mergeSessionId).toBe(1);
  });

  // Issue #1167 (docs/design.md §68): Close and the draft switch are rows of the Details panel, not header buttons.
  const headerButtons = () => {
    const end = container.querySelector<HTMLElement>('[class*="headerEnd"]')!;
    return [...end.querySelectorAll<HTMLButtonElement>('button')].map((b) => b.getAttribute('aria-label'));
  };

  it('has only Changes, Merge and Open in Review at the header\'s right end, whatever the state, and no pull request action buttons', async () => {
    for (const [state, label] of [
      ['open', 'Merge'],
      ['draft', 'Merge'],
      ['closed', 'Closed'],
      ['merged', 'Merged'],
    ] as const) {
      sessions = [withPr(1, { ...open, state })];
      await mount();
      expect(headerButtons()).toEqual(['Changes', label, 'Open in Review']);
      expect(container.querySelector('[data-pr-action]')).toBeNull();
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  it('does not read GET merge from the header, for a branch or a pull_request session', async () => {
    sessions = [{ ...(worktree(1, 'p5', 'x') as object), kind: { type: 'pull_request', number: 5 }, title: 'Five', pr_state: 'open' }];
    await mount();
    await settle();
    expect(apiGet.mock.calls.filter(([p]) => String(p).endsWith('/merge'))).toHaveLength(0);
  });

  it('a press on Merge opens the merge dialog, not a confirmation', async () => {
    sessions = [withPr(1, open)];
    await mount();
    await act(async () => mergeButton()!.click());
    expect(useAppStore.getState().mergeSessionId).toBe(1);
    expect(useAppStore.getState().prActionRequest).toBeNull();
  });

  it('reads the pull request side again when the 30-second list says the head or the state moved, and only then', async () => {
    sessions = [withPr(1, open)];
    await mount();
    client.setQueryData(keys.checks(1), { items: [] });
    client.setQueryData(keys.conversation(1), { items: [] });
    // The same list read again: nothing moves.
    await act(async () => {
      await client.invalidateQueries({ queryKey: keys.sessions() });
    });
    await settle();
    expect(client.getQueryState(keys.checks(1))!.isInvalidated).toBe(false);
    // A new head.
    sessions = [withPr(1, { ...open, head_sha: 'f'.repeat(40) })];
    await act(async () => {
      await client.invalidateQueries({ queryKey: keys.sessions() });
    });
    await settle();
    expect(client.getQueryState(keys.checks(1))!.isInvalidated).toBe(true);
    expect(client.getQueryState(keys.conversation(1))!.isInvalidated).toBe(true);
    // A new state.
    client.setQueryData(keys.checks(1), { items: [] });
    sessions = [withPr(1, { ...open, head_sha: 'f'.repeat(40), state: 'merged' })];
    await act(async () => {
      await client.invalidateQueries({ queryKey: keys.sessions() });
    });
    await settle();
    expect(client.getQueryState(keys.checks(1))!.isInvalidated).toBe(true);
  });

  it('does not read another worktree\'s queries again just because it was chosen', async () => {
    sessions = [withPr(1, open), withPr(2, { ...open, head_sha: 'f'.repeat(40) })];
    await mount();
    client.setQueryData(keys.checks(2), { items: [] });
    await act(async () => {
      container.querySelector('button[title="/d/serpiff/wt2"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(panels()!.getAttribute('data-session')).toBe('2');
    expect(client.getQueryState(keys.checks(2))!.isInvalidated).toBe(false);
  });

  it('shows the delete confirmation that MergeDialog asked for, and drops a request for a row it does not have', async () => {
    sessions = [withPr(1, open), withPr(2, open)];
    await mount();
    await act(async () => useAppStore.getState().setDevelopDeleteRequest(2));
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('wt2');
    await act(async () => {
      [...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent === 'Cancel')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(useAppStore.getState().developDeleteRequest).toBeNull();
    await act(async () => useAppStore.getState().setDevelopDeleteRequest(99));
    await settle();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    // Dropped at once: it cannot open later.
    expect(useAppStore.getState().developDeleteRequest).toBeNull();
  });

  it('does not open it for the default-branch row (the repository\'s clone), and drops the request', async () => {
    const clone = { ...(withPr(1, open) as object), worktree_path: '/r' };
    sessions = [clone, withPr(2, open)];
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [{ ...REPO, clone_branch: 'noi/wt1', clone_session_id: 1 }];
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return [];
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      throw new Error(`unexpected GET ${path}`);
    });
    await mount();
    await act(async () => useAppStore.getState().setDevelopDeleteRequest(1));
    await settle();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(useAppStore.getState().developDeleteRequest).toBeNull();
    // A real worktree's request still opens.
    await act(async () => useAppStore.getState().setDevelopDeleteRequest(2));
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
  });

  it('Esc over the delete confirmation closes only the confirmation: the card and the Review sidebar stay', async () => {
    sessions = [withPr(1, open), withPr(2, open)];
    useAppStore.setState({ developPanel: 'checks', windowWidth: 900, sidebarPanel: 'files' });
    await mount();
    await act(async () => useAppStore.getState().setDevelopDeleteRequest(2));
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    await act(async () => {
      document.querySelector('[role="alertdialog"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useAppStore.getState().developPanel).toBe('checks');
    expect(useAppStore.getState().sidebarPanel).toBe('files');
  });

  it('covers the chat (and not the panels\' card in a docked form) under a pop-out, and closes a pop-out flag the worktree cannot show', async () => {
    sessions = [withPr(1, open), worktree(2, 'plain', 'plain')];
    await mount();
    await act(async () => useAppStore.setState({ conversationDialogOpen: true }));
    expect(chat()!.parentElement!.hasAttribute('data-covered')).toBe(true);
    // Another worktree with no pull request: the pop-out cannot be drawn, so its flag is closed.
    await act(async () => {
      container.querySelector('button[title="/d/serpiff/plain"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(useAppStore.getState().conversationDialogOpen).toBe(false);
  });

  it('reads a worktree\'s queries again when it is chosen again after its pull request moved while it was away (A, B, A)', async () => {
    sessions = [withPr(1, open), withPr(2, open)];
    await mount();
    const pick = (dir: string) =>
      act(async () => {
        container.querySelector(`button[title="/d/serpiff/${dir}"]`)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    await pick('wt2');
    client.setQueryData(keys.checks(1), { items: [] });
    // While B is on screen the list says A moved: A is not on screen, so nothing reads it yet.
    sessions = [withPr(1, { ...open, head_sha: 'f'.repeat(40) }), withPr(2, open)];
    await act(async () => {
      await client.invalidateQueries({ queryKey: keys.sessions() });
    });
    await settle();
    expect(client.getQueryState(keys.checks(1))!.isInvalidated).toBe(false);
    await pick('wt1');
    await settle();
    expect(client.getQueryState(keys.checks(1))!.isInvalidated).toBe(true);
  });

  it('keeps the signatures across leaving the Develop screen (a trip to the Review mode)', async () => {
    sessions = [withPr(1, open)];
    await mount();
    act(() => root.unmount());
    sessions = [withPr(1, { ...open, state: 'merged' })];
    client.setQueryData(keys.checks(1), { items: [] });
    await act(async () => {
      await client.invalidateQueries({ queryKey: keys.sessions() });
    });
    root = createRoot(container);
    await mount();
    await settle();
    expect(client.getQueryState(keys.checks(1))!.isInvalidated).toBe(true);
  });

  it('does not read the merge box again when the pull request moved (MergeDialog\'s delayed re-read is its own)', async () => {
    sessions = [withPr(1, open)];
    await mount();
    client.setQueryData(keys.merge(1), { state: 'open' });
    client.setQueryData(keys.checks(1), { items: [] });
    sessions = [withPr(1, { ...open, head_sha: 'f'.repeat(40) })];
    await act(async () => {
      await client.invalidateQueries({ queryKey: keys.sessions() });
    });
    await settle();
    expect(client.getQueryState(keys.checks(1))!.isInvalidated).toBe(true);
    expect(client.getQueryState(keys.merge(1))!.isInvalidated).toBe(false);
  });

  it('resets the pop-out flags and the re-run watch when another worktree with a pull request is chosen', async () => {
    sessions = [withPr(1, open), withPr(2, open)];
    await mount();
    await act(async () => useAppStore.setState({ conversationDialogOpen: true, checkDialogRunId: 4, checksRerunAt: 123 }));
    await act(async () => {
      container.querySelector('button[title="/d/serpiff/wt2"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(useAppStore.getState()).toMatchObject({ conversationDialogOpen: false, checkDialogRunId: null, checksRerunAt: null });
  });

  it('returns the focus to the chat\'s input when the panel closes with the focus inside it', async () => {
    sessions = [withPr(1, open)];
    useAppStore.setState({ developPanel: 'checks', windowWidth: 3000 });
    await mount();
    const inside = document.createElement('button');
    container.querySelector('[data-sidebar-rail]')!.previousElementSibling!.appendChild(inside);
    inside.focus();
    expect(document.activeElement).toBe(inside);
    await act(async () => useAppStore.getState().closeDevelopPanel());
    expect(document.activeElement).toBe(container.querySelector('[data-chat-input]'));
  });

  it('returns the focus to the chat\'s input when the whole panel goes away because the worktree has no pull request', async () => {
    sessions = [withPr(1, open), worktree(2, 'plain', 'plain')];
    useAppStore.setState({ developPanel: 'checks', windowWidth: 3000 });
    await mount();
    const inside = document.createElement('button');
    container.querySelector('[data-sidebar-rail]')!.previousElementSibling!.appendChild(inside);
    await act(async () => inside.focus());
    // The selection changes without a focus move of its own (a keyboard shortcut, the list updating).
    await act(async () => useAppStore.getState().setDevelopSessionId(2));
    expect(rail()).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('[data-chat-input]'));
  });

  it('leaves the focus alone when it was not in the panel as it goes away', async () => {
    sessions = [withPr(1, open), worktree(2, 'plain', 'plain')];
    await mount();
    const outside = document.createElement('button');
    container.appendChild(outside);
    await act(async () => outside.focus());
    await act(async () => useAppStore.getState().setDevelopSessionId(2));
    expect(document.activeElement).toBe(outside);
  });

  it('closes the pop-out flags a Review screen left open when it mounts', async () => {
    sessions = [withPr(1, open)];
    useAppStore.setState({ conversationDialogOpen: true, checkDialogRunId: 3 });
    await mount();
    expect(useAppStore.getState().conversationDialogOpen).toBe(false);
    expect(useAppStore.getState().checkDialogRunId).toBeNull();
  });
});

describe('DevelopScreen: a worktree being deleted (docs/design.md §59 「削除を裏で進める」)', () => {
  const setup = (opts: { cloneSessionId?: number | null; cloneBranch?: string | null } = {}) => {
    const { cloneSessionId = null, cloneBranch = 'main' } = opts;
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [{ ...REPO, clone_branch: cloneBranch, clone_session_id: cloneSessionId }];
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return chats;
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      if (path.endsWith('/develop/removal-check')) return { blocker: null, message: null };
      throw new Error(`unexpected GET ${path}`);
    });
  };
  const rowOf = (dir: string) => container.querySelector(`nav button[title="/d/serpiff/${dir}"]`) as HTMLButtonElement;
  const press = (label: string) =>
    act(async () => {
      [...document.querySelectorAll('[role="alertdialog"] button')]
        .find((b) => b.textContent === label)!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 10))));

  beforeEach(() => {
    useAppStore.setState({ toasts: [], developDeleteRequest: null });
    chats = [
      { session_id: 1, chat_id: 11, title: '', claude: 'idle' },
      { session_id: 2, chat_id: 21, title: '', claude: 'idle' },
    ];
  });

  it('the status\'s removing shows the row dimmed with Deleting…, not choosable, without menu or +', async () => {
    useAppStore.setState({ developSessionId: 2 });
    setup();
    chats[0].removing = true;
    await mount();
    const button = rowOf('fix-login');
    expect(button.disabled).toBe(true);
    expect(button.textContent).toContain('Deleting…');
    expect(button.closest('[aria-busy="true"]')).not.toBeNull();
    const row = button.parentElement!;
    expect(row.querySelector('button[aria-label^="Actions for"]')).toBeNull();
    expect(row.querySelector('button[aria-label^="New session in"]')).toBeNull();
    // The other worktree is as before, and the choice stays on it.
    expect(rowOf('i55-callers').disabled).toBe(false);
    expect(chat()!.getAttribute('data-session')).toBe('2');
    expect(useAppStore.getState().developSessionId).toBe(2);
  });

  it('every chat row of the worktree is shown as deleting', async () => {
    chats = [
      { session_id: 1, chat_id: 11, title: 'a', claude: 'idle', removing: true },
      { session_id: 1, chat_id: 12, title: 'b', claude: 'idle', removing: true },
    ];
    setup();
    await mount();
    const buttons = [...container.querySelectorAll('nav div[aria-busy="true"] > button')] as HTMLButtonElement[];
    expect(buttons).toHaveLength(2);
    expect(buttons.every((b) => b.disabled && b.textContent!.includes('Deleting…'))).toBe(true);
    expect(rowOf('i55-callers').disabled).toBe(false);
  });

  it('the row the reader is on moves to the clone\'s row (its session is made) when the status says removing', async () => {
    useAppStore.setState({ developSessionId: 1 });
    setup();
    await mount();
    expect(chat()!.getAttribute('data-session')).toBe('1');
    const made = { ...worktree(9, '', 'main'), worktree_path: '/r', worktree_mode: 'external' };
    apiPost.mockImplementation(async () => {
      sessions = [...sessions, made]; // what the server lists from now on
      return { ...made, notes: [] };
    });
    chats = chats.map((c) => (c.session_id === 1 ? { ...c, removing: true } : c));
    await act(async () => {
      await client.refetchQueries({ queryKey: keys.developStatus() });
    });
    await settle();
    expect(apiPost).toHaveBeenCalledWith('/api/repos/1/develop', { clone: true });
    expect(useAppStore.getState().developSessionId).toBe(9);
  });

  it('moves to the clone\'s existing session, and does not move while another row is the one shown', async () => {
    const clone = { ...worktree(9, '', 'main'), worktree_path: '/r', worktree_mode: 'external' };
    sessions = [worktree(1, 'fix-login', 'noi/fix-login'), worktree(2, 'i55-callers', 'noi/i55'), clone];
    useAppStore.setState({ developSessionId: 1 });
    setup({ cloneSessionId: 9 });
    chats = chats.map((c) => (c.session_id === 1 ? { ...c, removing: true } : c));
    await mount();
    expect(useAppStore.getState().developSessionId).toBe(9);
    expect(apiPost).not.toHaveBeenCalledWith('/api/repos/1/develop', expect.anything());
    // Another worktree's deletion does not move it.
    chats = chats.map((c) => (c.session_id === 2 ? { ...c, removing: true } : c));
    await act(async () => {
      await client.refetchQueries({ queryKey: keys.developStatus() });
    });
    await settle();
    expect(useAppStore.getState().developSessionId).toBe(9);
  });

  it('with no clone row nothing is chosen, not even the first row of another repository', async () => {
    const other = { ...(worktree(7, 'other', 'other') as object), repo_id: 2 };
    sessions = [worktree(1, 'fix-login', 'noi/fix-login'), other];
    chats = [
      { session_id: 1, chat_id: 11, title: '', claude: 'idle', removing: true },
      { session_id: 7, chat_id: 71, title: '', claude: 'idle' },
    ];
    useAppStore.setState({ developSessionId: 1 });
    setup({ cloneBranch: null });
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO, { ...REPO, id: 2, name: 'other', path: '/r2', display_path: '/r2' }];
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return chats;
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      throw new Error(`unexpected GET ${path}`);
    });
    await mount();
    expect(chat()).toBeNull();
    expect(container.querySelector('main')!.textContent).toContain('Choose a worktree');
    // The remembered id stays on the deleting row until it is gone.
    expect(useAppStore.getState().developSessionId).toBe(1);
    expect(apiPost).not.toHaveBeenCalledWith('/api/repos/1/develop', expect.anything());
  });

  it('a repository whose clone is missing does not move to its clone row either', async () => {
    const clone = { ...worktree(9, '', 'main'), worktree_path: '/r', worktree_mode: 'external' };
    sessions = [worktree(1, 'fix-login', 'noi/fix-login'), clone];
    chats = [{ session_id: 1, chat_id: 11, title: '', claude: 'idle', removing: true }];
    useAppStore.setState({ developSessionId: 1 });
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [{ ...REPO, clone_branch: 'main', clone_session_id: 9, clone_missing: true }];
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return chats;
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      throw new Error(`unexpected GET ${path}`);
    });
    await mount();
    expect(useAppStore.getState().developSessionId).toBe(1);
    expect(chat()).toBeNull();
  });

  it('does not move the choice while another row is being opened', async () => {
    sessions = [worktree(1, 'fix-login', 'noi/fix-login')];
    useAppStore.setState({ developSessionId: 1 });
    setup();
    apiPost.mockImplementation(() => new Promise(() => {}));
    await mount();
    await act(async () => {
      container.querySelector('nav button[title="/r"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(apiPost).toHaveBeenCalledTimes(1);
    chats = [{ session_id: 1, chat_id: 11, title: '', claude: 'idle', removing: true }];
    await act(async () => {
      await client.refetchQueries({ queryKey: keys.developStatus() });
    });
    await settle();
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it('MergeDialog\'s delete request for a worktree already being deleted is dropped', async () => {
    chats[0].removing = true;
    setup();
    await mount();
    await act(async () => useAppStore.getState().setDevelopDeleteRequest(1));
    await settle();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(useAppStore.getState().developDeleteRequest).toBeNull();
  });

  it('the row stays Deleting… until the session list has been read again', async () => {
    useAppStore.setState({ developSessionId: 2 });
    setup();
    await mount();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const base = apiGet.getMockImplementation()!;
    apiDelete.mockResolvedValue(undefined);
    await act(async () => useAppStore.getState().setDevelopDeleteRequest(1));
    await settle();
    sessions = [worktree(2, 'i55-callers', 'noi/i55')];
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/sessions') await gate;
      return base(path);
    });
    await press('Delete');
    await settle();
    expect(apiDelete).toHaveBeenCalled();
    // The DELETE has answered, the list has not: still a deleting row.
    expect(rowOf('fix-login').disabled).toBe(true);
    expect(rowOf('fix-login').textContent).toContain('Deleting…');
    await act(async () => {
      release();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(rowOf('fix-login')).toBeNull();
  });

  it('while the clone row is being opened, the remembered deleting worktree is not overwritten', async () => {
    chats[0].removing = true;
    useAppStore.setState({ developSessionId: 1 });
    setup();
    apiPost.mockImplementation(() => new Promise(() => {}));
    await mount();
    expect(apiPost).toHaveBeenCalledWith('/api/repos/1/develop', { clone: true });
    expect(useAppStore.getState().developSessionId).toBe(1);
  });

  describe('a deletion that ends in another window', () => {
    // The status drops the entry; this window's session list still has the session until it is read again.
    const run = async (opts: { cloneBranch?: string | null }) => {
      useAppStore.setState({ developSessionId: 1 });
      setup(opts);
      chats[0].removing = true;
      await mount();
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => (release = r));
      let sessionGets = 0;
      const base = apiGet.getMockImplementation()!;
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/sessions') {
          sessionGets += 1;
          await gate;
        }
        return base(path);
      });
      const before = sessionGets;
      chats = chats.filter((c) => c.session_id !== 1);
      const stale = sessions;
      sessions = [worktree(2, 'i55-callers', 'noi/i55')];
      await act(async () => {
        await client.refetchQueries({ queryKey: keys.developStatus() });
      });
      await settle();
      return { release: () => act(async () => { release(); await new Promise((r) => setTimeout(r, 10)); }), gets: () => sessionGets - before, stale };
    };

    it('reads the sessions again at once and keeps the row deleting until then', async () => {
      const r = await run({});
      expect(r.gets()).toBe(1);
      expect(rowOf('fix-login').disabled).toBe(true);
      expect(rowOf('fix-login').textContent).toContain('Deleting…');
      await r.release();
      expect(rowOf('fix-login')).toBeNull();
    });

    it('with no clone row the vanished worktree is not chosen meanwhile', async () => {
      const r = await run({ cloneBranch: null });
      expect(chat()).toBeNull();
      await r.release();
      expect(rowOf('fix-login')).toBeNull();
    });
  });

  it('the toasts still come after the screen is gone', async () => {
    useAppStore.setState({ developSessionId: 2 });
    setup();
    let fail: (e: unknown) => void = () => {};
    apiDelete.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    await mount();
    await act(async () => useAppStore.getState().setDevelopDeleteRequest(1));
    await settle();
    await press('Delete');
    await act(async () => root.render(createElement('div')));
    await act(async () => {
      fail(new ApiError(500, 'git failed'));
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().toasts.map((x) => x.text)).toEqual(["Couldn't delete the worktree (git failed)"]);
  });

  it('confirming the dialog closes it at once; the worktree is deleting while the DELETE is in flight and the choice moves on', async () => {
    useAppStore.setState({ developSessionId: 1 });
    setup();
    const made = { ...worktree(9, '', 'main'), worktree_path: '/r', worktree_mode: 'external' };
    apiPost.mockImplementation(async () => {
      sessions = [...sessions, made];
      return { ...made, notes: [] };
    });
    let finish: (v: unknown) => void = () => {};
    apiDelete.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    await mount();
    await act(async () => useAppStore.getState().setDevelopDeleteRequest(1));
    await settle();
    await press('Delete');
    expect(apiDelete).toHaveBeenCalledWith('/api/sessions/1?remove_worktree=1');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(rowOf('fix-login').disabled).toBe(true);
    expect(rowOf('fix-login').textContent).toContain('Deleting…');
    expect(apiPost).toHaveBeenCalledWith('/api/repos/1/develop', { clone: true });
    sessions = [worktree(2, 'i55-callers', 'noi/i55'), made];
    chats = chats.filter((c) => c.session_id !== 1);
    await act(async () => {
      finish(undefined);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(rowOf('fix-login')).toBeNull();
  });

  it('a failure after the dialog closed puts the row back to normal, with a toast', async () => {
    useAppStore.setState({ developSessionId: 2 });
    setup();
    apiDelete.mockRejectedValue(new ApiError(409, 'dirty', undefined, undefined, undefined, undefined, 'worktree_dirty'));
    await mount();
    await act(async () => useAppStore.getState().setDevelopDeleteRequest(1));
    await settle();
    await press('Delete');
    await settle();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(rowOf('fix-login').disabled).toBe(false);
    expect(useAppStore.getState().toasts.map((x) => x.text)).toEqual([
      "Didn't delete fix-login: uncommitted changes appeared just before the deletion. Check again from Delete.",
    ]);
    // The choice is not given back.
    expect(useAppStore.getState().developSessionId).toBe(2);
  });
});

describe('DevelopScreen: a worktree being made (docs/design.md §59 「作成を裏で進める」)', () => {
  const setup = (opts: { cloneSessionId?: number | null; cloneBranch?: string | null } = {}) => {
    const { cloneSessionId = null, cloneBranch = null } = opts;
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [{ ...REPO, clone_branch: cloneBranch, clone_session_id: cloneSessionId }];
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return chats;
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      if (path === '/api/repos/1/branches') return { branches: [], total: 0 };
      throw new Error(`unexpected GET ${path}`);
    });
  };
  let finish: (v: unknown) => void;
  let fail: (e: unknown) => void;
  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 10))));
  const rowOf = (dir: string) => container.querySelector(`nav button[title="/d/serpiff/${dir}"]`) as HTMLButtonElement;
  const placeholder = () => container.querySelector('nav div[aria-busy="true"] > button') as HTMLButtonElement | null;
  const center = () => container.querySelector('[data-testid="develop-creating"]');
  const toasts = () => useAppStore.getState().toasts.map((x) => ({ text: x.text, tone: x.tone }));

  /** The dialog's Create for `branch`, the POST left pending until `finish` / `fail`. */
  async function create(branch = 'noi/brand-new') {
    apiPost.mockImplementation(
      (path) =>
        new Promise((resolve, reject) => {
          if (path !== '/api/repos/1/develop') return reject(new Error(`unexpected POST ${path}`));
          finish = resolve;
          fail = reject;
        }),
    );
    await act(async () => {
      [...container.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'New worktree')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const field = document.getElementById('nwd-branch') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, branch);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await settle();
  }

  beforeEach(() => {
    useAppStore.setState({ toasts: [], developCreating: null });
    chats = [
      { session_id: 1, chat_id: 11, title: '', claude: 'idle' },
      { session_id: 2, chat_id: 21, title: '', claude: 'idle' },
    ];
    setup();
  });

  it('closes the dialog at once, shows the placeholder row and chooses it, with the spinner and the name in the middle', async () => {
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    await create();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const row = placeholder()!;
    expect(row.textContent).toContain('noi-brand-new');
    expect(row.textContent).toContain('Creating…');
    expect(row.disabled).toBe(false);
    expect(row.getAttribute('aria-current')).toBe('true');
    // No "…" menu and no add-session button on it.
    expect(row.parentElement!.querySelector('button[aria-label^="Actions for"]')).toBeNull();
    expect(row.parentElement!.querySelector('button[aria-label^="New session in"]')).toBeNull();
    expect(center()!.textContent).toContain('Creating the worktree…');
    expect(center()!.textContent).toContain('noi-brand-new');
    expect(chat()).toBeNull();
    expect(useAppStore.getState().developSessionId).toBeNull();
    // It is sorted where the session will be: by name, among the worktrees.
    const order = [...container.querySelectorAll('nav [data-worktree-card] [data-row-key]')].map((b) => (b.textContent!.match(/fix-login|i55-callers|noi-brand-new/) ?? [''])[0]).filter((n) => n !== '');
    expect(order).toEqual(['fix-login', 'i55-callers', 'noi-brand-new']);
  });

  it('keeps the … button at the right end of the header while the placeholder is chosen', async () => {
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    await create();
    const more = container.querySelector('button[aria-label="More actions"]')!;
    expect(more).not.toBeNull();
    expect(more.parentElement!.parentElement!.lastElementChild).toBe(more.parentElement);
    // The placeholder is the chosen row, with no header info or end group: the "…" button pushes itself to the right.
    expect(placeholder()!.getAttribute('aria-current')).toBe('true');
    expect(container.querySelector('[class*="headerEnd"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Settings"]')!.parentElement!.className).toContain('appMenuAlone');
  });

  it('opens the created session when the placeholder is still chosen, and the placeholder and the real row never show together', async () => {
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    await create();
    const made = worktree(7, 'noi-brand-new', 'noi/brand-new');
    const seen: string[] = [];
    const observer = new MutationObserver(() => {
      const hasPlaceholder = placeholder() !== null;
      const hasReal = rowOf('noi-brand-new') !== null && !hasPlaceholder;
      seen.push(`${hasPlaceholder ? 'P' : '-'}${hasReal ? 'R' : '-'}`);
    });
    observer.observe(container, { childList: true, subtree: true, attributes: true });
    sessions = [...sessions, made];
    await act(async () => {
      finish({ ...made, notes: [{ code: 'fetch_failed', ref: 'origin/main' }] });
      await new Promise((r) => setTimeout(r, 20));
    });
    observer.disconnect();
    expect(chat()!.getAttribute('data-session')).toBe('7');
    expect(useAppStore.getState().developSessionId).toBe(7);
    expect(useAppStore.getState().developCreating).toBeNull();
    expect(placeholder()).toBeNull();
    expect(rowOf('noi-brand-new')).not.toBeNull();
    expect(center()).toBeNull();
    // Neither "both" nor "neither" at any step.
    expect(seen).not.toContain('--');
    expect(toasts()).toEqual([{ text: "Couldn't fetch origin/main; the worktree starts from the copy you have.", tone: 'info' }]);
  });

  it('does not move the choice when another row was picked meanwhile', async () => {
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    await create();
    await act(async () => {
      rowOf('i55-callers').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(chat()!.getAttribute('data-session')).toBe('2');
    const made = worktree(7, 'noi-brand-new', 'noi/brand-new');
    sessions = [...sessions, made];
    await act(async () => {
      finish({ ...made, notes: [] });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(chat()!.getAttribute('data-session')).toBe('2');
    expect(useAppStore.getState().developSessionId).toBe(2);
    expect(rowOf('noi-brand-new')).not.toBeNull();
    expect(placeholder()).toBeNull();
  });

  it('a failure removes the placeholder, says why in a danger toast and moves the choice to the clone row', async () => {
    setup({ cloneSessionId: 2, cloneBranch: 'main' });
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    await create();
    await act(async () => {
      fail(new ApiError(502, 'm', undefined, undefined, undefined, undefined, 'fetch_failed'));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(placeholder()).toBeNull();
    expect(toasts()).toEqual([{ text: "Couldn't create noi-brand-new: Couldn't fetch the branch from origin. Check the network and try again.", tone: 'danger' }]);
    expect(useAppStore.getState().developSessionId).toBe(2);
    expect(useAppStore.getState().developCreating).toBeNull();
    expect(chat()!.getAttribute('data-session')).toBe('2');
  });

  it('a failure with no usable clone chooses nothing', async () => {
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    await create();
    act(() => {
      fail(new ApiError(409, 'path already exists', undefined, undefined, undefined, undefined, 'path_exists', undefined, '~/d/serpiff/noi-brand-new'));
    });
    // The mutation's onError (toast, clearing the placeholder) can take more than one tick to land,
    // so wait for the placeholder itself rather than a fixed sleep.
    await vi.waitFor(() => expect(placeholder()).toBeNull());
    expect(toasts()[0].text).toBe("Couldn't create noi-brand-new: ~/d/serpiff/noi-brand-new already exists.");
    expect(chat()).toBeNull();
    expect(useAppStore.getState().developSessionId).toBeNull();
    expect(container.querySelector('main')!.textContent).toContain('Choose a worktree');
    // Picking a row works again.
    await act(async () => {
      rowOf('fix-login').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(chat()!.getAttribute('data-session')).toBe('1');
  });

  it('a failure leaves the choice alone when another row was picked, and several placeholders can coexist', async () => {
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    await create('first');
    const failFirst = fail;
    await create('second');
    expect(container.querySelectorAll('nav div[aria-busy="true"] > button')).toHaveLength(2);
    await act(async () => {
      rowOf('i55-callers').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      failFirst(new Error('boom'));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.querySelectorAll('nav div[aria-busy="true"] > button')).toHaveLength(1);
    expect(toasts()[0]).toEqual({ text: "Couldn't create first: boom", tone: 'danger' });
    expect(chat()!.getAttribute('data-session')).toBe('2');
  });

  it('the focus is not taken over once the reader has picked another row', async () => {
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    await create();
    placeholder()!.focus();
    await act(async () => {
      rowOf('i55-callers').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const made = worktree(7, 'noi-brand-new', 'noi/brand-new');
    sessions = [...sessions, made];
    await act(async () => {
      finish({ ...made, notes: [] });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.activeElement).not.toBe(rowOf('noi-brand-new'));
  });

  it('asks for the created branch\'s PR whether or not the placeholder is still chosen', async () => {
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    await create();
    await act(async () => {
      rowOf('i55-callers').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const made = worktree(7, 'noi-brand-new', 'noi/brand-new');
    sessions = [...sessions, made];
    apiPost.mockImplementation(async () => ({ branch_pr: null }));
    await act(async () => {
      finish({ ...made, notes: [] });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(apiPost.mock.calls.some(([path]) => path === '/api/sessions/7/branch-pr')).toBe(true);
  });

  it('pressing a row\'s add-session button while the placeholder is chosen: the creation\'s end opens nothing, and the new chat is where the reader goes', async () => {
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    await create();
    const made = worktree(7, 'noi-brand-new', 'noi/brand-new');
    let chatDone: (v: unknown) => void = () => {};
    const forCreation = apiPost.getMockImplementation()!;
    apiPost.mockImplementation((path, body) => (String(path).endsWith('/claude/chats') ? new Promise((r) => (chatDone = r)) : forCreation(path, body)));
    await act(async () => {
      (container.querySelector('button[aria-label="New session in fix-login"]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    sessions = [...sessions, made];
    await act(async () => {
      finish({ ...made, notes: [] });
      await new Promise((r) => setTimeout(r, 20));
    });
    // The created worktree was not opened, and nothing is chosen meanwhile.
    expect(useAppStore.getState().developSessionId).toBeNull();
    expect(placeholder()).toBeNull();
    chats = [...chats, { session_id: 1, chat_id: 12, title: '', claude: 'idle' }];
    await act(async () => {
      chatDone({ chat_id: 12 });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(useAppStore.getState().developSessionId).toBe(1);
    expect(useAppStore.getState().developCreating).toBeNull();
  });

  it('an add-session click that fails while the placeholder is chosen goes back to it; when the creation ended meanwhile, to what it made', async () => {
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    await create();
    let chatFail: (e: unknown) => void = () => {};
    const forCreation = apiPost.getMockImplementation()!;
    apiPost.mockImplementation((path, body) => (String(path).endsWith('/claude/chats') ? new Promise((_r, rej) => (chatFail = rej)) : forCreation(path, body)));
    const plus = () => container.querySelector('button[aria-label="New session in fix-login"]') as HTMLButtonElement;
    // The chat fails first: the placeholder is still the chosen row, and its success then opens the session.
    await act(async () => plus().dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(useAppStore.getState().developCreating!.left).toBe(true);
    await act(async () => {
      chatFail(new Error('no'));
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().developCreating!.left).toBe(false);
    expect(center()).not.toBeNull();
    const made = worktree(7, 'noi-brand-new', 'noi/brand-new');
    sessions = [...sessions, made];
    await act(async () => {
      finish({ ...made, notes: [] });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(useAppStore.getState().developSessionId).toBe(7);
  });

  it('an add-session click that fails after the creation succeeded opens what the creation made', async () => {
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    await create();
    let chatFail: (e: unknown) => void = () => {};
    const forCreation = apiPost.getMockImplementation()!;
    apiPost.mockImplementation((path, body) => (String(path).endsWith('/claude/chats') ? new Promise((_r, rej) => (chatFail = rej)) : forCreation(path, body)));
    await act(async () => (container.querySelector('button[aria-label="New session in fix-login"]') as HTMLButtonElement).dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const made = worktree(7, 'noi-brand-new', 'noi/brand-new');
    sessions = [...sessions, made];
    await act(async () => {
      finish({ ...made, notes: [] });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(useAppStore.getState().developSessionId).toBeNull();
    await act(async () => {
      chatFail(new Error('no'));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(useAppStore.getState().developSessionId).toBe(7);
    expect(useAppStore.getState().developCreating).toBeNull();
  });

  it('a failure does not move the choice to the clone when the reader has started to leave the placeholder', async () => {
    setup({ cloneSessionId: 2, cloneBranch: 'main' });
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    await create();
    act(() => useAppStore.getState().leaveDevelopCreating());
    await act(async () => {
      fail(new Error('boom'));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(useAppStore.getState().developSessionId).toBeNull();
    expect(toasts()[0].tone).toBe('danger');
  });

  it('another dialog\'s Open that succeeds while the placeholder is chosen takes the choice (the creation\'s end then opens nothing)', async () => {
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    await create();
    const adopted = worktree(2, 'i55-callers', 'noi/i55');
    act(() => useAppStore.getState().setDevelopSessionId(adopted.id));
    expect(useAppStore.getState().developCreating).toBeNull();
    const made = worktree(7, 'noi-brand-new', 'noi/brand-new');
    sessions = [...sessions, made];
    await act(async () => {
      finish({ ...made, notes: [] });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(useAppStore.getState().developSessionId).toBe(2);
  });

  it('the focus on the chosen placeholder goes to the real row once the session opens', async () => {
    useAppStore.setState({ developSessionId: 1 });
    await mount();
    await create();
    placeholder()!.focus();
    placeholder()!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    const made = worktree(7, 'noi-brand-new', 'noi/brand-new');
    sessions = [...sessions, made];
    await act(async () => {
      finish({ ...made, notes: [] });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(document.activeElement).toBe(rowOf('noi-brand-new'));
  });

  it('Open (an existing worktree) keeps waiting in the dialog: no placeholder, an error stays in the dialog', async () => {
    await mount();
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO];
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return chats;
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      if (path.startsWith('/api/repos/1/develop/target?')) {
        return { kind: 'worktree', branch: 'noi/fix-login', worktree: { path: '/d/serpiff/fix-login', display_path: '~/d/serpiff/fix-login', session_id: 1 }, pull_request: null, path_exists: false };
      }
      throw new Error(`unexpected GET ${path}`);
    });
    apiPost.mockRejectedValue(new ApiError(400, 'm', undefined, undefined, undefined, undefined, 'detached_head'));
    await act(async () => {
      [...container.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'New worktree')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const field = document.getElementById('nwd-branch') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'noi/fix-login');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    await settle();
    await act(async () => {
      document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await settle();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.querySelector('[role="alert"]')!.textContent).toContain('HEAD is detached');
    expect(placeholder()).toBeNull();
    expect(toasts()).toEqual([]);
  });

  describe('deleting the repository from the heading (Issue #1380)', () => {
    it('asks first (with the Develop lines), then deletes it and lets go of the chosen row', async () => {
      confirmAction.mockResolvedValue(true);
      apiDelete.mockImplementation(async () => {
        sessions = [];
        return undefined;
      });
      useAppStore.setState({ developSessionId: 2 });
      await mount();
      expect(chat()!.getAttribute('data-session')).toBe('2');
      await click(deleteRepoButton()!);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      // 3 sessions of the repository: the Review one counts too.
      expect(confirmAction).toHaveBeenCalledWith(
        'Delete repository noi/serpiff?\n\nIts 3 sessions and their managed worktrees will be removed.\nThe folders and branches of its Develop worktrees are kept.\nRunning chats and terminals are stopped.\nThe local clone at /r is not touched.',
      );
      expect(apiDelete).toHaveBeenCalledWith('/api/repos/1');
      expect(useAppStore.getState().developSessionId).toBeNull();
      expect(chat()).toBeNull();
    });

    it('does nothing when the confirmation is cancelled', async () => {
      confirmAction.mockResolvedValue(false);
      await mount();
      await click(deleteRepoButton()!);
      expect(confirmAction).toHaveBeenCalledTimes(1);
      expect(apiDelete).not.toHaveBeenCalled();
      expect(deleteRepoButton()).not.toBeNull();
    });

    it('while it is being deleted: Deleting… with a spinner in the heading, rows that cannot be chosen, and no "…"', async () => {
      confirmAction.mockResolvedValue(true);
      let finish: () => void = () => {};
      apiDelete.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
      useAppStore.setState({ developSessionId: 2 });
      await mount();
      await click(deleteRepoButton()!);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      const nav = container.querySelector('nav')!;
      // The open worktree is not closed (§1 「削除中の表示」): its chat stays and its row is still the current one.
      expect(chat()!.getAttribute('data-session')).toBe('2');
      expect(nav.querySelector('button[title="/d/serpiff/i55-callers"]')!.getAttribute('aria-current')).toBe('true');
      expect(nav.textContent).toContain('Deleting…');
      expect(deleteRepoButton()).toBeNull();
      expect(nav.querySelector('button[aria-label="New worktree in serpiff"]')).toBeNull();
      const rows = [...nav.querySelectorAll<HTMLButtonElement>('button[title^="/d/"]')];
      expect(rows).toHaveLength(2);
      expect(rows.every((b) => b.disabled)).toBe(true);
      expect(nav.querySelector('button[aria-haspopup="menu"]')).toBeNull();
      await act(async () => {
        finish();
        await new Promise((r) => setTimeout(r, 20));
      });
    });

    it('moves the choice to a row of another repository once it is gone (also on a 404, with no toast)', async () => {
      const OTHER = { ...REPO, id: 2, name: 'other', path: '/o', display_path: '/o', develop_worktree_dir: '/d/other', develop_worktree_dir_display: '~/d/other' };
      const elsewhere = { ...(worktree(5, 'elsewhere', 'noi/else') as object), repo_id: 2, worktree_path: '/d/other/elsewhere' };
      confirmAction.mockResolvedValue(true);
      apiDelete.mockImplementation(async () => {
        sessions = [elsewhere];
        throw new ApiError(404, 'gone');
      });
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/repos') return sessions.length === 1 ? [OTHER] : [REPO, OTHER];
        if (path === '/api/sessions') return sessions;
        if (path === '/api/develop/status') return chats;
        if (path === '/api/claude/usage') return { windows: [], received_at: null };
        throw new Error(`unexpected GET ${path}`);
      });
      sessions = [...sessions, elsewhere];
      useAppStore.setState({ developSessionId: 2, toasts: [] });
      await mount();
      expect(chat()!.getAttribute('data-session')).toBe('2');
      await click(deleteRepoButton()!);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(chat()!.getAttribute('data-session')).toBe('5');
      expect(useAppStore.getState().toasts).toHaveLength(0);
    });

    it('shows Deleting… when the deletion was started elsewhere (Review\'s ✕ shares the mutation cache)', async () => {
      let finish: () => void = () => {};
      apiDelete.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
      await mount();
      const observer = new QueryMutationObserver(client, deleteRepoMutationOptions(client));
      observer.subscribe(() => {});
      let done: Promise<unknown> = Promise.resolve();
      await act(async () => {
        done = observer.mutate({ repoId: 1, sessionIds: [1, 2, 3], label: 'noi/serpiff' }).catch(() => {});
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(container.querySelector('nav')!.textContent).toContain('Deleting…');
      expect(deleteRepoButton()).toBeNull();
      await act(async () => {
        finish();
        await done;
      });
    });

    it('when the deletion fails (409): a toast, the rows are normal again, and the choice and chat are untouched', async () => {
      confirmAction.mockResolvedValue(true);
      apiDelete.mockRejectedValue(new ApiError(409, 'busy'));
      useAppStore.setState({ developSessionId: 2, toasts: [] });
      await mount();
      await click(deleteRepoButton()!);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(useAppStore.getState().toasts.map((x) => x.text).join('\n')).toContain('Try again');
      const nav = container.querySelector('nav')!;
      expect(nav.textContent).not.toContain('Deleting…');
      expect(deleteRepoButton()).not.toBeNull();
      const row = nav.querySelector<HTMLButtonElement>('button[title="/d/serpiff/i55-callers"]')!;
      expect(row.disabled).toBe(false);
      expect(row.getAttribute('aria-current')).toBe('true');
      expect(chat()!.getAttribute('data-session')).toBe('2');
      expect(useAppStore.getState().developSessionId).toBe(2);
    });
  });
});
