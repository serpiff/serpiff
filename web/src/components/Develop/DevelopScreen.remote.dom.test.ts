// @vitest-environment happy-dom
//
// The Develop screen from outside (docs/design.md §98): the list, the chat and the changes are there, and what §98 withdraws
// (terminal, creating and deleting worktrees, chats added and closed, bots, the plan's usage, keep-awake, the rail, Open in Review, the gear, a row with no
// session) is not drawn and not asked for.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { overrideRemoteModeForStory } from '../../lib/remoteAccess';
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
const confirmAction = vi.fn<(message: string) => Promise<boolean>>();
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  confirmAction: (message: string) => confirmAction(message),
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
const contexts: { diff: boolean; pr: boolean }[] = [];
vi.mock('../Sidebar/SidebarPanels', () => ({
  SidebarPanels: ({ sessionId, railHost, developContext }: { sessionId: number; railHost?: HTMLElement | null; developContext?: { diff: boolean; pr: boolean } }) =>
    {
      if (developContext !== undefined) contexts.push(developContext);
      return createElement('div', { 'data-testid': 'panels', 'data-session': sessionId, 'data-rail': railHost ? 'host' : 'none' });
    },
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
  // The default branch has a clone row but no session yet (§59).
  clone_branch: 'main',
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

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let undo: (() => void) | undefined;

beforeEach(() => {
  contexts.length = 0;
  resetDevelopScreenMemory();
  apiGet.mockReset();
  apiPost.mockReset();
  apiDelete.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/repos') return [REPO];
    if (path === '/api/sessions') return [worktree(1, 'fix-login', 'noi/fix-login'), worktree(2, 'i55-callers', 'noi/i55')];
    if (path === '/api/develop/status') return [{ session_id: 1, chat_id: 11, title: '', claude: 'busy' }];
    throw new Error(`unexpected GET ${path}`);
  });
  useAppStore.setState({ developDiffOpen: false, appMode: 'develop', developSessionId: null, developChatId: null, developBotId: 5, selectedSessionId: null, developListWidth: 260, developTerminalOpen: false, terminalOpen: false });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  undo?.();
});

async function mount(remote: boolean, props: { reviewChip?: ReactNode } = {}) {
  undo = overrideRemoteModeForStory(remote);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(DevelopScreen, props)));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

const rows = () => [...container.querySelectorAll('nav button[data-row-key]')].map((b) => b.getAttribute('title'));
const labelled = (prefix: string) => [...container.querySelectorAll(`[aria-label^="${prefix}"]`)];
const asked = (path: string) => apiGet.mock.calls.some(([p]) => p === path);

describe('DevelopScreen from outside', () => {
  it('lists the worktrees that have a session and opens the first one\'s chat', async () => {
    await mount(true);
    expect(rows()).toEqual(['/d/serpiff/fix-login', '/d/serpiff/i55-callers']);
    expect(container.querySelector('[data-testid="chat"]')!.getAttribute('data-session')).toBe('1');
    expect(container.querySelector('button[aria-label="Develop mode"]')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('draws none of what §98 withdraws, and does not ask for it', async () => {
    useAppStore.setState({ developTerminalOpen: true });
    await mount(true);
    // No New worktree (the list's +, a heading's +), no delete, no add-session, no row menu.
    expect(labelled('New worktree')).toEqual([]);
    expect(labelled('Delete repository')).toEqual([]);
    expect(container.querySelector('nav button[aria-label^="New session in"]')).toBeNull();
    expect(container.querySelector('nav button[aria-haspopup="menu"]')).toBeNull();
    // No Bots section, though a bot was chosen before: the worktree's chat is shown.
    expect(container.querySelector('nav [aria-label="Bots"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat"]')!.getAttribute('data-session')).toBe('1');
    // No terminal, rail, Open in Review, gear or keep-awake.
    expect(container.querySelector('[data-testid="terminal"]')).toBeNull();
    expect(container.querySelector('[data-testid="panels"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Open in Review"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Settings"]')).toBeNull();
    expect(container.querySelector('[aria-label="Keep Mac awake"]')).toBeNull();
    expect(asked('/api/bots')).toBe(false);
    expect(asked('/api/claude/usage')).toBe(false);
    expect(asked('/api/keep-awake')).toBe(false);
    expect(apiPost).not.toHaveBeenCalled();
    // The status of the chats is read: it is served from outside.
    expect(asked('/api/develop/status')).toBe(true);
  });

  it('has neither the feedback nor the phone button, and the footer band is empty (Issue #1548)', async () => {
    await mount(true);
    expect(container.querySelector('[data-rail-action]')).toBeNull();
    const column = container.querySelector('nav')!.closest('[class*="listColumn"]')!;
    expect((column.lastElementChild as HTMLElement).matches(':empty')).toBe(true);
  });

  it('keeps a default-branch row that has a session, and hides one that has none', async () => {
    const clone = { ...worktree(3, 'serpiff', 'main'), worktree_path: '/r' };
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [{ ...REPO, clone_session_id: 3 }];
      if (path === '/api/sessions') return [clone, worktree(1, 'fix-login', 'noi/fix-login')];
      if (path === '/api/develop/status') return [];
      throw new Error(`unexpected GET ${path}`);
    });
    await mount(true);
    expect(rows()).toContain('/r');
    expect(rows()).toContain('/d/serpiff/fix-login');
    // The same repository with no session on its clone: its row is not drawn (choosing it would make the session).
    act(() => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO];
      if (path === '/api/sessions') return [worktree(1, 'fix-login', 'noi/fix-login')];
      if (path === '/api/develop/status') return [];
      throw new Error(`unexpected GET ${path}`);
    });
    client.clear();
    await mount(true);
    expect(rows()).toEqual(['/d/serpiff/fix-login']);
  });

  it('has no PR panels, pop-outs or stack chip for a worktree with a pull request, and no rail while the chat shows', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO];
      if (path === '/api/sessions') return [{ ...(worktree(1, 'fix-login', 'noi/fix-login') as object), branch_pr: { number: 12, title: 'PR 12', state: 'open', head_sha: 'c'.repeat(40) } }];
      if (path === '/api/develop/status') return [];
      throw new Error(`unexpected GET ${path}`);
    });
    await mount(true);
    expect(container.textContent).toContain('#12');
    expect(container.querySelector('[data-testid="panels"]')).toBeNull();
    expect(container.querySelector('[aria-label*="stack" i]')).toBeNull();
  });

  it('with a pull request and the changes shown, has Files, Calls and Usages and none of the PR panels', async () => {
    useAppStore.setState({ developDiffOpen: true });
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO];
      if (path === '/api/sessions') return [{ ...(worktree(1, 'fix-login', 'noi/fix-login') as object), branch_pr: { number: 12, title: 'PR 12', state: 'open', head_sha: 'c'.repeat(40) } }];
      if (path === '/api/develop/status') return [];
      throw new Error(`unexpected GET ${path}`);
    });
    apiPost.mockResolvedValue({ range: 'branch', base_sha: 'b'.repeat(40), tree_sha: 't'.repeat(40), head_sha: 'h'.repeat(40), commits_ahead: 0, uncommitted_files: 0, files: 0, pr_number: 12, pr_has_more: false });
    await mount(true);
    expect(container.querySelector('[data-testid="panels"]')).not.toBeNull();
    // `SidebarPanels` is the stand-in; what matters is the context the screen hands it: the diff's panels, and no pull request.
    expect(contexts.at(-1)).toEqual({ diff: true, pr: false });
  });

  it('keeps the rail with the diff\'s panels only while the changes show', async () => {
    useAppStore.setState({ developDiffOpen: true });
    apiPost.mockResolvedValue({ range: 'branch', base_sha: 'b'.repeat(40), tree_sha: 't'.repeat(40), head_sha: 'h'.repeat(40), commits_ahead: 0, uncommitted_files: 0, files: 0, pr_number: null, pr_has_more: false });
    await mount(true);
    const panels = container.querySelector('[data-testid="panels"]');
    expect(panels).not.toBeNull();
    expect(panels!.getAttribute('data-session')).toBe('1');
  });

  it('keeps the footer\'s review chip while it has no usage or keep-awake', async () => {
    await mount(true, { reviewChip: createElement('span', { 'data-testid': 'chip' }) });
    expect(container.querySelector('[data-testid="chip"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Usage');
  });

  it('with nothing to open and no repository to add, the empty screen has no button', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO];
      if (path === '/api/sessions') return [];
      if (path === '/api/develop/status') return [];
      throw new Error(`unexpected GET ${path}`);
    });
    await mount(true);
    expect(container.querySelector('main button')).toBeNull();
  });
});

describe('DevelopScreen on the Mac\'s own page', () => {
  it('still has the clone row, New worktree, the Bots section and its usage read', async () => {
    useAppStore.setState({ developBotId: null });
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO];
      if (path === '/api/sessions') return [worktree(1, 'fix-login', 'noi/fix-login')];
      if (path === '/api/develop/status') return [];
      if (path === '/api/bots') return [];
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      if (path === '/api/features') return { keep_awake: true };
      if (path === '/api/keep-awake') return { on: false };
      throw new Error(`unexpected GET ${path}`);
    });
    await mount(false);
    expect(rows().length).toBe(2);
    expect(rows()).toContain('/r');
    expect(labelled('New worktree').length).toBeGreaterThan(0);
    expect(asked('/api/bots')).toBe(true);
    expect(asked('/api/claude/usage')).toBe(true);
  });
});

describe('DevelopScreen from outside: folding the worktree section (Issue #1549)', () => {
  it('has the worktree heading only, and folds the rows from it', async () => {
    localStorage.clear();
    useAppStore.setState({ developBotId: null, developCollapsedSections: new Set() });
    await mount(true);
    const toggles = [...container.querySelectorAll<HTMLButtonElement>('nav button[aria-expanded]')].filter((b) => b.closest('h3') === null);
    expect(toggles.map((b) => b.textContent)).toEqual(['Worktrees']);
    await act(async () => toggles[0]!.click());
    expect(rows()).toEqual([]);
    expect(toggles[0]!.textContent).toBe('Worktrees(2)');
    localStorage.clear();
    useAppStore.setState({ developCollapsedSections: new Set() });
  });
});
