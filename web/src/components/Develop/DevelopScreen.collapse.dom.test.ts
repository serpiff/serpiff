// @vitest-environment happy-dom
//
// The Develop list's folds on the screen (Issue #1502, docs/design.md §59 「リポジトリごとに畳む」): what opens a folded repository.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
  BotChat: () => null,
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

// The dialog is its own screen; here only what it hands the screen (`onCreating`, `onCreated`) matters.
vi.mock('./NewWorktreeDialog', () => ({
  NewWorktreeDialog: ({ onCreating, onCreated }: { onCreating: (key: string, name: string, repoId: number) => void; onCreated: (session: unknown) => void }) =>
    createElement(
      'div',
      { 'data-testid': 'new-dialog' },
      createElement('button', { 'data-act': 'creating', onClick: () => onCreating('k1', 'new-one', 1) }),
      createElement('button', { 'data-act': 'created', onClick: () => onCreated({ id: 2, repo_id: 1, kind: { type: 'pull_request', number: 5 }, notes: [] }) }),
    ),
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


let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let sessions: unknown[];
let sessionsDelay: Promise<void> | null;

beforeEach(() => {
  localStorage.clear();
  sessions = [worktree(1, 'fix-login', 'noi/fix-login'), worktree(2, 'i55-callers', 'noi/i55')];
  sessionsDelay = null;
  resetDevelopScreenMemory();
  apiGet.mockReset();
  apiPost.mockReset();
  apiDelete.mockReset();
  confirmAction.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/repos') return [REPO];
    if (path === '/api/sessions') {
      await sessionsDelay;
      return sessions;
    }
    if (path === '/api/develop/status') return [];
    if (path === '/api/claude/usage') return { windows: [], received_at: null };
    throw new Error(`unexpected GET ${path}`);
  });
  useAppStore.setState({
    appMode: 'develop',
    developSessionId: null,
    developChatId: null,
    developCreating: null,
    developBotId: null,
    developOpenNonce: 0,
    developOpenHandled: 0,
    developCollapsedRepos: new Set(),
    developListWidth: 260,
    developTerminalOpen: false,
    terminalOpen: false,
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
});

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(DevelopScreen)));
  });
  await settle();
}
const toggle = () => container.querySelector<HTMLButtonElement>('nav h3 button')!;
const rowCount = () => container.querySelectorAll('nav button[data-row-key]').length;
const stored = () => JSON.parse(localStorage.getItem('serpiff-develop-collapsed-repos') ?? '[]') as number[];

describe('DevelopScreen: folded repositories', () => {
  it('folds and unfolds from the heading, and remembers it in localStorage', async () => {
    await mount();
    expect(rowCount()).toBe(2);
    await act(async () => toggle().click());
    expect(rowCount()).toBe(0);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(stored()).toEqual([1]);
    await act(async () => toggle().click());
    expect(rowCount()).toBe(2);
    expect(stored()).toEqual([]);
  });

  it('keeps a repository folded when the remembered selection is restored at startup', async () => {
    useAppStore.setState({ developSessionId: 2, developCollapsedRepos: new Set([1]) });
    await mount();
    expect(rowCount()).toBe(0);
    expect(useAppStore.getState().developCollapsedRepos.has(1)).toBe(true);
  });

  it('keeps it folded when a missing selection falls to the first row', async () => {
    useAppStore.setState({ developSessionId: 99, developCollapsedRepos: new Set([1]) });
    await mount();
    expect(rowCount()).toBe(0);
  });

  it('opens the repository of a session opened from outside (openSessionInDevelop), and writes it', async () => {
    localStorage.setItem('serpiff-develop-collapsed-repos', '[1]');
    useAppStore.setState({ developCollapsedRepos: new Set([1]) });
    await mount();
    expect(rowCount()).toBe(0);
    await act(async () => useAppStore.getState().openSessionInDevelop(2));
    await settle();
    expect(rowCount()).toBe(2);
    expect(stored()).toEqual([]);
    // Once per open: what the reader folds afterwards stays folded.
    await act(async () => toggle().click());
    await settle();
    expect(rowCount()).toBe(0);
    expect(stored()).toEqual([1]);
  });

  it('opens the repository of a chat opened from the Review footer bell (openChatInDevelop)', async () => {
    useAppStore.setState({ developCollapsedRepos: new Set([1]) });
    await mount();
    await act(async () => useAppStore.getState().openChatInDevelop(1, 11));
    await settle();
    expect(rowCount()).toBe(2);
  });

  it('waits for the session list when the open comes before it is read', async () => {
    let release!: () => void;
    sessionsDelay = new Promise<void>((r) => (release = r));
    useAppStore.setState({ developCollapsedRepos: new Set([1]) });
    await mount();
    await act(async () => useAppStore.getState().openSessionInDevelop(1));
    await settle();
    expect(useAppStore.getState().developCollapsedRepos.has(1)).toBe(true);
    await act(async () => release());
    await settle();
    expect(useAppStore.getState().developCollapsedRepos.has(1)).toBe(false);
    expect(rowCount()).toBe(2);
  });

  const dialogButton = (act: string) => container.querySelector<HTMLButtonElement>(`[data-testid="new-dialog"] [data-act="${act}"]`)!;

  it('opens the repository when the New worktree dialog starts a creation there, and writes it', async () => {
    localStorage.setItem('serpiff-develop-collapsed-repos', '[1]');
    useAppStore.setState({ developCollapsedRepos: new Set([1]) });
    await mount();
    await act(async () => useAppStore.getState().requestDevelopFromPr(1, 5));
    await settle();
    // The dialog only opened (a cancel would leave the repository folded).
    expect(useAppStore.getState().developCollapsedRepos.has(1)).toBe(true);
    await act(async () => dialogButton('creating').click());
    expect(useAppStore.getState().developCollapsedRepos.has(1)).toBe(false);
    expect(stored()).toEqual([]);
  });

  it('opens the repository of an existing worktree the dialog opens (a PR whose branch has one)', async () => {
    useAppStore.setState({ developCollapsedRepos: new Set([1]) });
    await mount();
    await act(async () => useAppStore.getState().requestDevelopFromPr(1, 5));
    await settle();
    await act(async () => dialogButton('created').click());
    expect(useAppStore.getState().developCollapsedRepos.has(1)).toBe(false);
  });

  it('a creation selected by the store alone (not by the dialog) opens nothing', async () => {
    useAppStore.setState({ developCollapsedRepos: new Set([1]) });
    await mount();
    await act(async () => useAppStore.getState().selectDevelopCreating('k1', 'new-one', 1));
    expect(useAppStore.getState().developCollapsedRepos.has(1)).toBe(true);
  });

  it('drops an open whose session is not in the list once the list has answered: a later read opens nothing', async () => {
    useAppStore.setState({ developCollapsedRepos: new Set([1]) });
    await mount();
    await act(async () => useAppStore.getState().openSessionInDevelop(99));
    await settle();
    expect(useAppStore.getState().developOpenHandled).toBe(useAppStore.getState().developOpenNonce);
    // The reader chooses a worktree; the list changes and is read again.
    useAppStore.getState().setDevelopSessionId(2);
    sessions = [...sessions];
    await act(async () => void (await client.invalidateQueries({ queryKey: ['sessions'] })));
    await settle();
    expect(useAppStore.getState().developCollapsedRepos.has(1)).toBe(true);
    expect(rowCount()).toBe(0);
  });

  it('opening a bot opens no repository', async () => {
    useAppStore.setState({ developCollapsedRepos: new Set([1]) });
    await mount();
    await act(async () => useAppStore.getState().openBotInDevelop(5));
    await settle();
    expect(useAppStore.getState().developCollapsedRepos.has(1)).toBe(true);
  });
});
