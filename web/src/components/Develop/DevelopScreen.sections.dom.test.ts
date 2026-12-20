// @vitest-environment happy-dom
//
// The Develop list's folded sections on the screen (Issue #1549, docs/design.md §59 「区画ごとに畳む」): folding, the count and mark, the 40% cap, and what opens a folded section.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BotRecord, StandaloneChat } from '../../api/types';
import { useAppStore } from '../../store';
import { resetDevelopScreenMemory } from '../../lib/developScreenMemory';
import { DevelopScreen } from './DevelopScreen';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiPatch = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiDelete = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
  apiPatch: (path: string, body?: unknown) => apiPatch(path, body),
  apiDelete: (path: string) => apiDelete(path),
}));
vi.mock('../ClaudeChat/ClaudeChat', () => ({
  ClaudeChat: ({ sessionId }: { sessionId: number }) =>
    createElement('div', { key: `${sessionId}`, 'data-testid': 'chat', 'data-session': sessionId }, createElement('textarea', { 'data-chat-input': '' })),
  BotChat: ({ botId }: { botId: number }) => createElement('div', { key: `bot:${botId}`, 'data-testid': 'bot-chat', 'data-bot': botId }),
  StandaloneChat: ({ chatId }: { chatId: number }) => createElement('div', { key: `chat:${chatId}`, 'data-testid': 'standalone-chat', 'data-chat': chatId }),
}));
vi.mock('../Terminal/TerminalPanel', () => ({
  TerminalPanel: ({ sessionId, scope }: { sessionId: number; scope?: string }) =>
    createElement('section', { 'data-testid': 'terminal', 'data-session': sessionId, 'data-scope': scope }),
}));
vi.mock('./NewWorktreeDialog', () => ({
  NewWorktreeDialog: ({ onCreating, onCreated }: { onCreating: (key: string, name: string, repoId: number) => void; onCreated: (session: unknown) => void }) =>
    createElement(
      'div',
      { 'data-testid': 'new-dialog' },
      createElement('button', { 'data-act': 'creating', onClick: () => onCreating('k1', 'new-one', 1) }),
      createElement('button', { 'data-act': 'created', onClick: () => onCreated({ id: 2, repo_id: 1, kind: { type: 'pull_request', number: 5 }, notes: [] }) }),
    ),
}));
vi.mock('./NewBotDialog', () => ({
  NewBotDialog: ({ onCreated }: { onCreated: (bot: unknown) => void }) =>
    createElement('div', { 'data-testid': 'new-bot-dialog' }, createElement('button', { 'data-act': 'bot-created', onClick: () => onCreated({ id: 5 }) })),
}));
vi.mock('../Sidebar/SidebarPanels', () => ({
  SidebarPanels: ({ sessionId }: { sessionId: number }) => createElement('div', { 'data-testid': 'panels', 'data-session': sessionId }),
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

const worktree = (id: number, dir: string, branch: string) => ({
  id,
  repo_id: 1,
  kind: { type: 'local_branch', name: branch },
  title: null,
  base_ref: 'origin/main',
  head_sha: 'a'.repeat(40),
  merge_base_sha: 'b'.repeat(40),
  worktree_path: `/d/serpiff/${dir}`,
  worktree_mode: 'develop',
  develop: true,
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

const chat = (id: number, title: string, claude: StandaloneChat['claude'] = null): StandaloneChat => ({ id, title, claude, last_active_at: '2026-12-13T09:00:00Z', created_at: '2026-12-13T08:00:00Z' });
const bot = (id: number, name: string): BotRecord => ({
  id,
  name,
  folder: name,
  display: `~/serpiff/bots/${name}`,
  created_at: '2026-11-25T09:00:00Z',
  chat_id: id * 10,
  title: '',
  claude: null,
  schedule_alert: false,
  schedules: 0,
  icon: null,
  color: null,
  avatar: null,
});

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let chats: StandaloneChat[];
let sessions: unknown[];
let sessionsGate: Promise<void> | null;
let repos: unknown[];
let bots: BotRecord[];

beforeEach(() => {
  localStorage.clear();
  sessionsGate = null;
  sessions = [worktree(1, 'fix-login', 'noi/fix-login'), worktree(2, 'i55-callers', 'noi/i55')];
  repos = [REPO];
  chats = [chat(3, 'Weather APIs', 'permission'), chat(4, '')];
  bots = [bot(5, 'pr-watch')];
  resetDevelopScreenMemory();
  apiGet.mockReset();
  apiPost.mockReset();
  apiPatch.mockReset();
  apiDelete.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/repos') return repos;
    if (path === '/api/sessions') {
      await sessionsGate;
      return sessions;
    }
    if (path === '/api/develop/status') return [];
    if (path === '/api/bots') return bots;
    if (path === '/api/chats') return chats;
    if (path === '/api/claude/usage') return { windows: [], received_at: null };
    throw new Error(`unexpected GET ${path}`);
  });
  useAppStore.setState({
    appMode: 'develop',
    developSessionId: null,
    developChatId: null,
    developBotId: null,
    developStandaloneId: null,
    developCreating: null,
    developListWidth: 260,
    developTerminalOpen: false,
    developOpenNonce: 0,
    developOpenHandled: 0,
    developCollapsedRepos: new Set(),
    developCollapsedSections: new Set(),
    toasts: [],
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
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
async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await settle();
}

const sectionEl = (label: string) => container.querySelector(`section[aria-label="${label}"]`)!;
const headingOf = (label: string) => sectionEl(label).querySelector<HTMLButtonElement>('button[aria-expanded]')!;
const worktreesToggle = () => container.querySelector<HTMLButtonElement>('nav > div > button[aria-expanded]')!;
const rowCount = () => container.querySelectorAll('nav button[data-row-key]').length;
const stored = () => JSON.parse(localStorage.getItem('serpiff-develop-collapsed-sections') ?? '[]') as string[];
const fold = (...s: Array<'chats' | 'bots' | 'worktrees'>) => {
  localStorage.setItem('serpiff-develop-collapsed-sections', JSON.stringify(s));
  useAppStore.setState({ developCollapsedSections: new Set(s) });
};
const dialogButton = (id: string, act: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"] [data-act="${act}"]`)!;

describe('DevelopScreen: folded sections (Issue #1549)', () => {
  it('folds each section from its heading, hides its rows, shows (N), and remembers it', async () => {
    await mount();
    expect(sectionEl('Chats').querySelectorAll('[data-standalone-id]')).toHaveLength(2);
    expect(headingOf('Chats').getAttribute('aria-expanded')).toBe('true');
    expect(headingOf('Chats').getAttribute('aria-controls')).not.toBeNull();
    await click(headingOf('Chats'));
    expect(sectionEl('Chats').querySelectorAll('[data-standalone-id]')).toHaveLength(0);
    expect(headingOf('Chats').getAttribute('aria-expanded')).toBe('false');
    expect(headingOf('Chats').getAttribute('aria-controls')).toBeNull();
    expect(headingOf('Chats').textContent).toContain('(2)');
    // The `+` is a separate button and is still there.
    expect(sectionEl('Chats').querySelector('button[aria-label="New chat"]')).not.toBeNull();
    expect(stored()).toEqual(['chats']);

    await click(headingOf('Bots'));
    expect(sectionEl('Bots').querySelectorAll('[data-bot-id]')).toHaveLength(0);
    expect(headingOf('Bots').textContent).toContain('(1)');

    await click(worktreesToggle());
    expect(rowCount()).toBe(0);
    expect(container.querySelector('nav [class*="scroll"]')).toBeNull();
    // Two worktrees (the repository has no clone row here).
    expect(worktreesToggle().textContent).toContain('(2)');
    expect(stored()).toEqual(['chats', 'bots', 'worktrees']);

    await click(worktreesToggle());
    expect(rowCount()).toBe(2);
    expect(stored()).toEqual(['chats', 'bots']);
  });

  it('counts the worktrees of a folded repository too, and shows the strongest mark of a folded section left of the +', async () => {
    useAppStore.setState({ developCollapsedRepos: new Set([1]) });
    fold('chats', 'worktrees');
    await mount();
    expect(worktreesToggle().textContent).toContain('(2)');
    const chatsHeading = headingOf('Chats').parentElement!;
    const mark = chatsHeading.querySelector('[data-mark="permission"], [role="img"]')!;
    expect(mark).not.toBeNull();
    expect(mark.getAttribute('aria-label')).toBe('1 waiting for permission');
    // The mark is before the + (always shown, no hover swap).
    const plus = chatsHeading.querySelector('button[aria-label="New chat"]')!;
    expect(mark.compareDocumentPosition(plus) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Open: no count, no mark.
    await click(headingOf('Chats'));
    expect(headingOf('Chats').textContent).not.toContain('(');
    expect(headingOf('Chats').parentElement!.querySelector('[role="img"]')).toBeNull();
  });

  it('lifts the 40% cap of Chats and Bots while the worktree section is folded', async () => {
    await mount();
    expect(sectionEl('Bots').className).not.toContain('uncapped');
    await click(worktreesToggle());
    expect(sectionEl('Chats').className).toContain('uncapped');
    expect(sectionEl('Bots').className).toContain('uncapped');
    await click(worktreesToggle());
    expect(sectionEl('Bots').className).not.toContain('uncapped');
  });

  it('keeps sections folded when the remembered selection is restored at startup', async () => {
    fold('worktrees');
    useAppStore.setState({ developSessionId: 2 });
    await mount();
    expect(rowCount()).toBe(0);
    expect(stored()).toEqual(['worktrees']);
  });

  it('keeps the worktree section folded when the selected worktree disappears and the choice falls to the default-branch row', async () => {
    repos = [{ ...REPO, clone_branch: 'main', clone_session_id: 9 }];
    sessions = [worktree(1, 'fix-login', 'noi/fix-login'), worktree(2, 'i55-callers', 'noi/i55'), { ...worktree(9, '', 'main'), worktree_path: '/r' }];
    useAppStore.setState({ developSessionId: 2 });
    await mount();
    fold('worktrees');
    sessions = [sessions[0], sessions[2]];
    await act(async () => void (await client.invalidateQueries({ queryKey: ['sessions'] })));
    await settle();
    expect(stored()).toEqual(['worktrees']);
    expect(rowCount()).toBe(0);
    // The choice did land on the default-branch row: unfolding by hand shows it selected.
    await click(worktreesToggle());
    expect(container.querySelector('nav [data-session-id="9"] button[data-row-key][aria-current="true"]')).not.toBeNull();
  });

  it('a PR request (Open in Develop for a PR with no worktree) opens no section, even with a bot or chat chosen earlier', async () => {
    fold('bots', 'chats');
    useAppStore.setState({ developBotId: 5 });
    await mount();
    await act(async () => useAppStore.getState().requestDevelopFromPr(1, 5));
    await settle();
    expect(stored()).toEqual(['bots', 'chats']);
    useAppStore.setState({ developBotId: null, developStandaloneId: 3 });
    await act(async () => useAppStore.getState().requestDevelopFromPr(1, 6));
    await settle();
    expect(stored()).toEqual(['bots', 'chats']);
  });

  it('the + buttons do not fold or unfold: only a creation opens the section', async () => {
    fold('bots', 'worktrees');
    await mount();
    await click(sectionEl('Bots').querySelector('button[aria-label="New bot"]')!);
    expect(container.querySelector('[data-testid="new-bot-dialog"]')).not.toBeNull();
    expect(stored()).toEqual(['bots', 'worktrees']);
    await click(container.querySelector('nav button[aria-label="New worktree"]')!);
    expect(container.querySelector('[data-testid="new-dialog"]')).not.toBeNull();
    expect(stored()).toEqual(['bots', 'worktrees']);
    await click(dialogButton('new-dialog', 'creating'));
    expect(stored()).toEqual(['bots']);
  });

  it('shows no count while the lists are not read yet', async () => {
    fold('chats', 'bots', 'worktrees');
    apiGet.mockImplementation(() => new Promise(() => {}));
    await mount();
    expect(headingOf('Chats').textContent).toBe('Chats');
    expect(headingOf('Bots').textContent).toBe('Bots');
    expect(worktreesToggle().textContent).toBe('Worktrees');
  });

  it('opens the worktree section and the repository for a session opened from outside', async () => {
    fold('worktrees');
    useAppStore.setState({ developCollapsedRepos: new Set([1]) });
    await mount();
    await act(async () => useAppStore.getState().openSessionInDevelop(2));
    await settle();
    expect(stored()).toEqual([]);
    expect(useAppStore.getState().developCollapsedRepos.has(1)).toBe(false);
    expect(rowCount()).toBe(2);
  });

  it('opens Bots for a bot and Chats for a chat opened from the Review footer bell', async () => {
    fold('chats', 'bots', 'worktrees');
    await mount();
    await act(async () => useAppStore.getState().openBotInDevelop(5));
    await settle();
    expect(stored()).toEqual(['chats', 'worktrees']);
    await act(async () => useAppStore.getState().openStandaloneInDevelop(3));
    await settle();
    expect(stored()).toEqual(['worktrees']);
  });

  it('opens Chats when + makes a chat', async () => {
    fold('chats');
    apiPost.mockResolvedValue(chat(9, 'x'));
    await mount();
    await click(sectionEl('Chats').querySelector('button[aria-label="New chat"]')!);
    expect(stored()).toEqual([]);
  });

  it('opens Bots when New bot finishes creating', async () => {
    fold('bots');
    await mount();
    await click(sectionEl('Bots').querySelector('button[aria-label="New bot"]')!);
    await click(dialogButton('new-bot-dialog', 'bot-created'));
    expect(stored()).toEqual([]);
  });

  it('opens the worktree section when New worktree starts creating or Open imports one, not when the dialog only opens', async () => {
    fold('worktrees');
    await mount();
    await act(async () => useAppStore.getState().requestDevelopFromPr(1, 5));
    await settle();
    expect(stored()).toEqual(['worktrees']);
    await click(dialogButton('new-dialog', 'creating'));
    expect(stored()).toEqual([]);

    fold('worktrees');
    await act(async () => useAppStore.getState().requestDevelopFromPr(1, 6));
    await settle();
    await click(dialogButton('new-dialog', 'created'));
    expect(stored()).toEqual([]);
  });

  it('waits for the session list when the open comes before it holds the session, then opens the section and repository', async () => {
    fold('worktrees');
    useAppStore.setState({ developCollapsedRepos: new Set([1]) });
    let release!: () => void;
    sessionsGate = new Promise<void>((r) => (release = r));
    await mount();
    await act(async () => useAppStore.getState().openSessionInDevelop(2));
    await settle();
    expect(stored()).toEqual(['worktrees']);
    await act(async () => release());
    await settle();
    expect(stored()).toEqual([]);
    expect(useAppStore.getState().developCollapsedRepos.has(1)).toBe(false);
  });

  it('opens nothing when the session is not in the list once it is read, and a later reload opens nothing either', async () => {
    fold('worktrees');
    useAppStore.setState({ developCollapsedRepos: new Set([1]) });
    await mount();
    await act(async () => useAppStore.getState().openSessionInDevelop(99));
    await settle();
    sessions = [...sessions, worktree(99, 'late', 'noi/late')];
    await act(async () => void (await client.invalidateQueries({ queryKey: ['sessions'] })));
    await settle();
    expect(stored()).toEqual(['worktrees']);
    expect(useAppStore.getState().developCollapsedRepos.has(1)).toBe(true);
  });
});
