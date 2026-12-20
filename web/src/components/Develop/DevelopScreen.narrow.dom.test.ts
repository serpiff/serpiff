// @vitest-environment happy-dom
//
// The Develop screen on the narrow screen (docs/design.md §98): the list, the chat and the changes are full screens, one at a time. Choosing a row goes to its chat,
// `Changes` / `Chat` and `←` move between them, what §98 withdraws is not drawn, and the state is the wide screen's (the worktree, the chat, the changes' flag).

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

const asked = (path: string) => apiGet.mock.calls.some(([p]) => p === path);

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let undo: (() => void) | undefined;

beforeEach(() => {
  contexts.length = 0;
  resetDevelopScreenMemory();
  apiGet.mockReset();
  apiPost.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/repos') return [REPO];
    if (path === '/api/sessions') return [worktree(1, 'fix-login', 'noi/fix-login'), worktree(2, 'i55-callers', 'noi/i55')];
    if (path === '/api/develop/status') return [{ session_id: 1, chat_id: 11, title: '', claude: 'busy' }];
    throw new Error(`unexpected GET ${path}`);
  });
  useAppStore.setState({
    developDiffOpen: false,
    appMode: 'develop',
    developSessionId: null,
    developChatId: null,
    developBotId: 5,
    selectedSessionId: null,
    developListWidth: 260,
    developTerminalOpen: false,
    terminalOpen: false,
    windowWidth: 390,
    developNarrowView: 'list',
    developNarrowMenuOpen: false,
    narrowListOpen: false,
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  undo?.();
  useAppStore.setState({ windowWidth: 1280 });
});

async function mount(remote = false, props: { reviewChip?: ReactNode } = {}) {
  undo = overrideRemoteModeForStory(remote);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(DevelopScreen, props)));
  });
  await settle();
}
async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

const $ = (sel: string) => container.querySelector<HTMLElement>(sel);
const rows = () => [...container.querySelectorAll('nav button[data-row-key]')].map((b) => b.getAttribute('title'));
const view = () => $('[data-narrow-develop]')?.getAttribute('data-narrow-view');
const click = (el: Element | null) => act(() => (el as HTMLElement).click());
const toggle = () => $('[data-narrow-develop-toggle]');

describe('the narrow Develop: the list', () => {
  it('starts on the list: the mode toggle and the rows, no chat, and the screen is the fixed full screen', async () => {
    await mount();
    expect(view()).toBe('list');
    expect(container.querySelector('button[aria-label="Develop mode"]')!.getAttribute('aria-pressed')).toBe('true');
    expect(rows()).toEqual(['/r', '/d/serpiff/fix-login', '/d/serpiff/i55-callers']);
    expect($('[data-testid="chat"]')).toBeNull();
    expect($('[data-narrow-develop-header]')).toBeNull();
  });

  it('draws nothing that §98 withdraws: no +, delete, add-session, row menu, Bots, footer, rail', async () => {
    await mount();
    expect(container.querySelector('[aria-label^="New worktree"]')).toBeNull();
    expect(container.querySelector('[aria-label^="Delete repository"]')).toBeNull();
    expect(container.querySelector('nav button[aria-label^="New session in"]')).toBeNull();
    expect(container.querySelector('nav button[aria-haspopup="menu"]')).toBeNull();
    expect(container.querySelector('nav [aria-label="Bots"]')).toBeNull();
    expect(container.querySelector('[aria-label="Keep Mac awake"]')).toBeNull();
    // The bots are not asked for their section (`botsRead` is read on the Mac's own page for the bell chip, §94), the plan's usage is not.
    expect(asked('/api/claude/usage')).toBe(false);
  });

  it('has the clone row without a session on the Mac\'s own narrow window, and not from outside', async () => {
    await mount(false);
    expect(rows()).toContain('/r');
    act(() => root.unmount());
    container.remove();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    client.clear();
    await mount(true);
    expect(rows()).not.toContain('/r');
  });
});

describe('the narrow Develop: the chat and the changes', () => {
  it('choosing a row opens its chat under a header with the name, Changes and the menu', async () => {
    await mount();
    click($('nav button[data-row-key]:not([title="/r"])'));
    await settle();
    expect(view()).toBe('chat');
    expect(useAppStore.getState().developSessionId).toBe(1);
    expect($('[data-testid="chat"]')!.getAttribute('data-session')).toBe('1');
    const header = $('[data-narrow-develop-header]')!;
    expect(header.textContent).toContain('fix-login');
    expect(header.querySelector('[aria-label="Back to the worktrees"]')).not.toBeNull();
    expect(header.querySelector('[aria-label="Conversation menu"]')).not.toBeNull();
    expect(toggle()!.getAttribute('data-narrow-develop-toggle')).toBe('changes');
    expect(container.querySelector('nav')).toBeNull();
    expect($('[data-testid="terminal"]')).toBeNull();
    expect($('[data-testid="panels"]')).toBeNull();
  });

  it('shows a PR badge right of the name that links to GitHub', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO];
      if (path === '/api/sessions') return [{ ...(worktree(1, 'fix-login', 'noi/fix-login') as object), branch_pr: { number: 12, title: 'PR 12', state: 'open', head_sha: 'c'.repeat(40) } }];
      if (path === '/api/develop/status') return [];
      throw new Error(`unexpected GET ${path}`);
    });
    useAppStore.setState({ developNarrowView: 'chat', developSessionId: 1 });
    await mount();
    const link = $('[data-narrow-develop-header] a[href]')!;
    expect(link.getAttribute('href')).toBe('https://github.com/noi/serpiff/pull/12');
  });

  it('the menu button flips the store\'s flag, which the chat\'s controls read', async () => {
    useAppStore.setState({ developNarrowView: 'chat', developSessionId: 1 });
    await mount();
    click($('[aria-label="Conversation menu"]'));
    expect(useAppStore.getState().developNarrowMenuOpen).toBe(true);
    click($('[aria-label="Conversation menu"]'));
    expect(useAppStore.getState().developNarrowMenuOpen).toBe(false);
  });

  it('Changes opens the changes with a Files button and Chat to come back; no rail is drawn', async () => {
    apiPost.mockResolvedValue({ range: 'branch', base_sha: 'b'.repeat(40), tree_sha: 't'.repeat(40), head_sha: 'h'.repeat(40), commits_ahead: 0, uncommitted_files: 0, files: 3, pr_number: null, pr_has_more: false });
    useAppStore.setState({ developNarrowView: 'chat', developSessionId: 1 });
    await mount();
    click(toggle());
    await settle();
    expect(useAppStore.getState().developDiffOpen).toBe(true);
    expect(view()).toBe('changes');
    expect(toggle()!.getAttribute('data-narrow-develop-toggle')).toBe('chat');
    expect($('[data-develop-changes]')).not.toBeNull();
    // The Files sheet is `NarrowList` (closed until the button), and the rail's shell is not there.
    expect($('[data-narrow-list]')!.getAttribute('data-open')).toBe('false');
    const files = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Files')!;
    click(files);
    expect(useAppStore.getState().narrowListOpen).toBe(true);
    expect($('[data-narrow-list]')!.getAttribute('data-open')).toBe('true');
    // The only panels are the sheet's (Files, for the changes' own snapshot): none in a rail.
    expect(contexts.at(-1)).toEqual({ diff: true, pr: false });
    expect(container.querySelector('[data-sidebar-rail]')).toBeNull();
    click(toggle());
    await settle();
    expect(useAppStore.getState().developDiffOpen).toBe(false);
    expect(useAppStore.getState().narrowListOpen).toBe(false);
    expect(view()).toBe('chat');
  });

  it('← goes back to the list and closes the changes', async () => {
    apiPost.mockResolvedValue({ range: 'branch', base_sha: 'b'.repeat(40), tree_sha: 't'.repeat(40), head_sha: 'h'.repeat(40), commits_ahead: 0, uncommitted_files: 0, files: 0, pr_number: null, pr_has_more: false });
    useAppStore.setState({ developNarrowView: 'chat', developSessionId: 1, developDiffOpen: true });
    await mount();
    expect(view()).toBe('changes');
    click($('[aria-label="Back to the worktrees"]'));
    await settle();
    expect(view()).toBe('list');
    expect(useAppStore.getState().developDiffOpen).toBe(false);
    expect(useAppStore.getState().developSessionId).toBe(1);
  });

  it('widening keeps the worktree and the chat, and draws the wide screen (list and chat side by side)', async () => {
    useAppStore.setState({ developNarrowView: 'chat', developSessionId: 2, developBotId: null });
    await mount();
    expect($('[data-narrow-develop]')).not.toBeNull();
    act(() => useAppStore.setState({ windowWidth: 1280 }));
    await settle();
    expect($('[data-narrow-develop]')).toBeNull();
    expect($('[data-testid="chat"]')!.getAttribute('data-session')).toBe('2');
    expect(rows().length).toBeGreaterThan(0);
  });

  it('an open from outside (the open count moves) while narrow lands on the chat', async () => {
    await mount();
    expect(view()).toBe('list');
    act(() => useAppStore.getState().openSessionInDevelop(2));
    await settle();
    expect(view()).toBe('chat');
    expect($('[data-testid="chat"]')!.getAttribute('data-session')).toBe('2');
  });

  it('keeps the saved bot choice (the wide screen\'s) instead of overwriting it with the first row', async () => {
    await mount();
    await settle();
    expect(useAppStore.getState().developBotId).toBe(5);
    click($('nav button[data-row-key]:not([title="/r"])'));
    await settle();
    // Choosing a worktree is the reader's own choice: it lets go of the bot, as on the wide screen.
    expect(useAppStore.getState().developBotId).toBeNull();
  });

  it('does not put the focus in the chat\'s input when the changes close (it would raise the keyboard); it stays on the header button', async () => {
    apiPost.mockResolvedValue({ range: 'branch', base_sha: 'b'.repeat(40), tree_sha: 't'.repeat(40), head_sha: 'h'.repeat(40), commits_ahead: 0, uncommitted_files: 0, files: 0, pr_number: null, pr_has_more: false });
    useAppStore.setState({ developNarrowView: 'chat', developSessionId: 1, developBotId: null });
    await mount();
    (document.activeElement as HTMLElement | null)?.blur();
    click(toggle());
    await settle();
    expect(view()).toBe('changes');
    (document.activeElement as HTMLElement | null)?.blur();
    click(toggle());
    await settle();
    expect(view()).toBe('chat');
    expect(document.activeElement?.hasAttribute('data-chat-input')).toBe(false);
    expect(document.activeElement).toBe(toggle());
  });

  it('a row chosen while the changes are open (left by a wide window) lands on its chat, not on the changes', async () => {
    apiPost.mockResolvedValue({ range: 'branch', base_sha: 'b'.repeat(40), tree_sha: 't'.repeat(40), head_sha: 'h'.repeat(40), commits_ahead: 0, uncommitted_files: 0, files: 0, pr_number: null, pr_has_more: false });
    useAppStore.setState({ developDiffOpen: true, developBotId: null });
    await mount();
    click($('nav button[data-row-key]:not([title="/r"])'));
    await settle();
    expect(useAppStore.getState().developDiffOpen).toBe(false);
    expect(view()).toBe('chat');
  });

  it('goes back to the list when the worktree shown is gone', async () => {
    useAppStore.setState({ developNarrowView: 'chat', developSessionId: 1, developBotId: null });
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [];
      if (path === '/api/sessions') return [];
      if (path === '/api/develop/status') return [];
      throw new Error(`unexpected GET ${path}`);
    });
    await mount();
    await settle();
    expect(view()).toBe('list');
  });

  it('puts the focus on the chosen row when back on the list, and on ← in the chat', async () => {
    useAppStore.setState({ developBotId: null });
    await mount();
    click($('nav button[data-row-key]:not([title="/r"])'));
    await settle();
    expect(document.activeElement).toBe($('[data-narrow-develop-header] button'));
    click($('[aria-label="Back to the worktrees"]'));
    await settle();
    expect(document.activeElement?.getAttribute('aria-current')).toBe('true');
  });

  it('goes back to the list when the shown worktree is gone though another one is left (it must not switch silently)', async () => {
    useAppStore.setState({ developNarrowView: 'chat', developSessionId: 9, developBotId: null });
    await mount();
    await settle();
    expect(view()).toBe('list');
  });

  it('moves the focus from the chat\'s input to the toggle when Changes opens', async () => {
    apiPost.mockResolvedValue({ range: 'branch', base_sha: 'b'.repeat(40), tree_sha: 't'.repeat(40), head_sha: 'h'.repeat(40), commits_ahead: 0, uncommitted_files: 0, files: 0, pr_number: null, pr_has_more: false });
    useAppStore.setState({ developNarrowView: 'chat', developSessionId: 1, developBotId: null });
    await mount();
    ($('[data-chat-input]') as HTMLElement).focus();
    expect(document.activeElement?.hasAttribute('data-chat-input')).toBe(true);
    click(toggle());
    await settle();
    expect(document.activeElement).toBe(toggle());
  });

  it('a row chosen with the changes left open puts the focus on ←, not on the toggle', async () => {
    apiPost.mockResolvedValue({ range: 'branch', base_sha: 'b'.repeat(40), tree_sha: 't'.repeat(40), head_sha: 'h'.repeat(40), commits_ahead: 0, uncommitted_files: 0, files: 0, pr_number: null, pr_has_more: false });
    useAppStore.setState({ developDiffOpen: true, developBotId: null });
    await mount();
    click($('nav button[data-row-key]:not([title="/r"])'));
    await settle();
    expect(document.activeElement).toBe($('[data-narrow-develop-header] button'));
  });
});

describe('the narrow Develop: folding the sections (Issue #1549, §59 「区画ごとに畳む」)', () => {
  it('has Chats and worktree headings to fold, and no Bots', async () => {
    localStorage.clear();
    useAppStore.setState({ developBotId: null, developCollapsedSections: new Set() });
    await mount();
    const toggles = [...container.querySelectorAll<HTMLButtonElement>('nav button[aria-expanded]')].filter((b) => b.closest('h3') === null);
    expect(toggles.map((b) => b.textContent)).toEqual(['Chats', 'Worktrees']);
    expect(container.querySelector('nav [aria-label="Bots"]')).toBeNull();
    await click(toggles[1]!);
    expect(rows()).toEqual([]);
    expect(toggles[1]!.textContent).toBe('Worktrees(3)');
    localStorage.clear();
    useAppStore.setState({ developCollapsedSections: new Set() });
  });
});
