// @vitest-environment happy-dom
//
// The Chats section and a standalone chat in the Develop screen (docs/design.md §104): the section above the Bots, the marks and names, `+` making a chat
// with no dialog, choosing one (the chat alone: no terminal, no rail), the saved choice (restored; let go of only once the list has been read to its end),
// the bot, the worktree rows and the chat taking each other's place, and Rename / Open folder / Delete.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { BotRecord, StandaloneChat } from '../../api/types';
import { overrideRemoteModeForStory } from '../../lib/remoteAccess';
import { rehydrateFromOtherWindow, useAppStore } from '../../store';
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
let sessions: unknown[];
let repos: unknown[];
let chats: StandaloneChat[];
let bots: BotRecord[];

beforeEach(() => {
  sessions = [worktree(1, 'fix-login', 'noi/fix-login'), worktree(2, 'i55-callers', 'noi/i55')];
  repos = [REPO];
  chats = [chat(3, 'Weather APIs'), chat(4, '')];
  bots = [bot(5, 'pr-watch')];
  resetDevelopScreenMemory();
  apiGet.mockReset();
  apiPost.mockReset();
  apiPatch.mockReset();
  apiDelete.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/repos') return repos;
    if (path === '/api/sessions') return sessions;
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
    developTerminalOpen: true,
    developOpenNonce: 0,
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
});

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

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

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const coded = (status: number, message: string, code: string) => new ApiError(status, message, undefined, undefined, undefined, undefined, code);

const standaloneChat = () => container.querySelector('[data-testid="standalone-chat"]');
const botChat = () => container.querySelector('[data-testid="bot-chat"]');
const worktreeChat = () => container.querySelector('[data-testid="chat"]');
const section = () => container.querySelector('section[aria-label="Chats"]')!;
const rowOf = (id: number) => container.querySelector(`[data-standalone-id="${id}"]`)!;
const rowButton = (id: number) => rowOf(id).querySelector('button[title]')!;
const botRow = () => container.querySelector('[data-bot-id] button[title="~/serpiff/bots/pr-watch"]')!;
const buttonByText = (scope: ParentNode, text: string) => [...scope.querySelectorAll('button')].find((b) => b.textContent === text)!;

async function openMenu(id: number) {
  await click(rowOf(id).querySelector('button[aria-haspopup="menu"]')!);
}

describe('Chats section', () => {
  it('lists the chats under a Chats heading with +, above the Bots, in the server\'s order, and a chat with no name says New chat', async () => {
    await mount();
    expect(section().textContent).toContain('Chats');
    expect(section().querySelector('button[aria-label="New chat"]')).not.toBeNull();
    expect([...section().querySelectorAll('[data-standalone-id]')].map((r) => r.querySelector('button[title]')!.textContent)).toEqual(['Weather APIs', 'New chat']);
    const nav = container.querySelector('nav')!;
    expect(nav.children[0]).toBe(section());
    expect(nav.children[1]).toBe(container.querySelector('section[aria-label="Bots"]'));
  });

  it('draws the heading and + with no chat at all', async () => {
    chats = [];
    await mount();
    expect(section().querySelector('button[aria-label="New chat"]')).not.toBeNull();
    expect(section().querySelectorAll('[data-standalone-id]')).toHaveLength(0);
  });

  it('marks a row like a worktree (busy, permission, done)', async () => {
    chats = [chat(3, 'a', 'busy'), chat(4, 'b', 'permission'), chat(5, 'c', 'done'), chat(6, 'd', 'idle')];
    await mount();
    const mark = (id: number) => rowOf(id).querySelector('[aria-label]:not(button)');
    expect(mark(3)!.getAttribute('aria-label')).toBe('Claude is working');
    expect(mark(4)!.getAttribute('aria-label')).toBe('Claude is waiting for your answer');
    expect(mark(5)!.getAttribute('data-mark')).toBe('done');
    expect(mark(6)).toBeNull();
  });

  it('reads the list again every 2 seconds while Develop is shown', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await mount();
      const reads = () => apiGet.mock.calls.filter(([p]) => p === '/api/chats').length;
      const before = reads();
      await act(async () => {
        vi.advanceTimersByTime(2100);
      });
      expect(reads()).toBeGreaterThan(before);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('+', () => {
  it('makes a chat with no dialog and chooses what the server returns', async () => {
    apiPost.mockImplementation(async (path) => {
      expect(path).toBe('/api/chats');
      chats = [chat(9, ''), ...chats];
      return chat(9, '');
    });
    await mount();
    await click(section().querySelector('button[aria-label="New chat"]')!);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(standaloneChat()!.getAttribute('data-chat')).toBe('9');
    expect(useAppStore.getState().developStandaloneId).toBe(9);
    expect(rowButton(9).getAttribute('aria-current')).toBe('true');
  });

  it('chooses the empty chat the server gives back instead of a new one', async () => {
    apiPost.mockResolvedValue(chat(4, ''));
    await mount();
    await click(section().querySelector('button[aria-label="New chat"]')!);
    expect(useAppStore.getState().developStandaloneId).toBe(4);
  });

  it('sends one request for two clicks while the first is answered', async () => {
    let answer!: (c: StandaloneChat) => void;
    apiPost.mockImplementation(() => new Promise((r) => (answer = r as (c: StandaloneChat) => void)));
    await mount();
    const plus = section().querySelector('button[aria-label="New chat"]')!;
    await click(plus);
    await click(plus);
    expect(apiPost).toHaveBeenCalledTimes(1);
    chats = [chat(9, ''), ...chats];
    await act(async () => {
      answer(chat(9, ''));
    });
    await settle();
    expect(useAppStore.getState().developStandaloneId).toBe(9);
  });

  it('says so in a toast when the server refuses', async () => {
    apiPost.mockRejectedValue(new Error('boom'));
    await mount();
    await click(section().querySelector('button[aria-label="New chat"]')!);
    expect(useAppStore.getState().developStandaloneId).toBeNull();
    expect(useAppStore.getState().toasts.some((t) => t.text.includes('boom'))).toBe(true);
  });
});

describe('choosing a chat', () => {
  it('shows the chat alone: no terminal, no rail, and names it in the header', async () => {
    await mount();
    expect(worktreeChat()!.getAttribute('data-session')).toBe('1');
    expect(container.querySelector('[data-testid="terminal"]')).not.toBeNull();
    await click(rowButton(3));
    expect(standaloneChat()!.getAttribute('data-chat')).toBe('3');
    expect(worktreeChat()).toBeNull();
    expect(container.querySelector('[data-testid="terminal"]')).toBeNull();
    expect(container.querySelector('[data-testid="panels"]')).toBeNull();
    const s = useAppStore.getState();
    expect([s.developStandaloneId, s.developBotId, s.developSessionId, s.developChatId]).toEqual([3, null, null, null]);
    expect(rowButton(3).getAttribute('aria-current')).toBe('true');
    expect(container.querySelector('span[title="Weather APIs"]')!.closest('[class*="headerInfo"]')).not.toBeNull();
  });

  it('takes the place of a bot or a worktree row, and is let go of by choosing either', async () => {
    await mount();
    await click(botRow());
    expect(useAppStore.getState().developBotId).toBe(5);
    await click(rowButton(3));
    expect([useAppStore.getState().developStandaloneId, useAppStore.getState().developBotId]).toEqual([3, null]);
    expect(botChat()).toBeNull();
    await click(botRow());
    expect([useAppStore.getState().developStandaloneId, useAppStore.getState().developBotId]).toEqual([null, 5]);
    await click(rowButton(4));
    await click(container.querySelector('button[title="/d/serpiff/i55-callers"]')!);
    expect([useAppStore.getState().developStandaloneId, useAppStore.getState().developSessionId]).toEqual([null, 2]);
    expect(worktreeChat()!.getAttribute('data-session')).toBe('2');
  });

  it('is let go of by every other way a worktree or a bot is chosen, and the bell opens a chat the same way', async () => {
    await mount();
    await click(rowButton(3));
    act(() => useAppStore.getState().openSessionInDevelop(2));
    await settle();
    expect([useAppStore.getState().developStandaloneId, useAppStore.getState().developSessionId]).toEqual([null, 2]);
    act(() => useAppStore.getState().openStandaloneInDevelop(4));
    await settle();
    expect([useAppStore.getState().developStandaloneId, useAppStore.getState().developSessionId]).toEqual([4, null]);
    act(() => useAppStore.getState().openBotInDevelop(5));
    expect([useAppStore.getState().developStandaloneId, useAppStore.getState().developBotId]).toEqual([null, 5]);
    act(() => useAppStore.getState().openStandaloneInDevelop(3));
    act(() => useAppStore.getState().selectDevelopCreating('k', 'new-one', 1));
    expect([useAppStore.getState().developStandaloneId, useAppStore.getState().developCreating !== null]).toEqual([null, true]);
  });

  it('does not let the first worktree take the choice while a chat is chosen, and is restored after a restart', async () => {
    useAppStore.setState({ developStandaloneId: 4 });
    await mount();
    expect(standaloneChat()!.getAttribute('data-chat')).toBe('4');
    expect(useAppStore.getState().developSessionId).toBeNull();
    expect(worktreeChat()).toBeNull();
    expect(rowButton(4).getAttribute('aria-current')).toBe('true');
  });

  it('goes back to the first worktree row once the list has been read without the chat', async () => {
    useAppStore.setState({ developStandaloneId: 99 });
    await mount();
    expect(standaloneChat()).toBeNull();
    expect(useAppStore.getState().developStandaloneId).toBeNull();
    expect(worktreeChat()!.getAttribute('data-session')).toBe('1');
  });

  it('is kept while the list cannot be read (it says nothing about the chat)', async () => {
    useAppStore.setState({ developStandaloneId: 4 });
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/chats') throw new Error('down');
      if (path === '/api/repos') return repos;
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return [];
      if (path === '/api/bots') return bots;
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      throw new Error(`unexpected GET ${path}`);
    });
    await mount();
    expect(useAppStore.getState().developStandaloneId).toBe(4);
    expect(standaloneChat()!.getAttribute('data-chat')).toBe('4');
  });
});

describe('a row\'s menu', () => {
  it('has Rename, Open folder and Delete', async () => {
    await mount();
    await openMenu(3);
    expect([...document.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)).toEqual(['Rename…', 'Open folder', 'Delete']);
  });

  it('Rename sends the trimmed name and closes, even when it is the shown one (that fixes an automatic name); an empty name sends nothing', async () => {
    apiPatch.mockResolvedValue(chat(3, 'Forecasts'));
    await mount();
    await openMenu(3);
    await click(buttonByText(document.body, 'Rename…'));
    const input = document.querySelector<HTMLInputElement>('#chat-rename')!;
    expect(input.value).toBe('Weather APIs');
    await click(buttonByText(document.body, 'Rename'));
    expect(apiPatch).toHaveBeenCalledWith('/api/chats/3', { title: 'Weather APIs' });
    expect(document.querySelector('#chat-rename')).toBeNull();
    apiPatch.mockClear();
    await openMenu(3);
    await click(buttonByText(document.body, 'Rename…'));
    await type(document.querySelector<HTMLInputElement>('#chat-rename')!, '  Forecasts  ');
    await click(buttonByText(document.body, 'Rename'));
    expect(apiPatch).toHaveBeenCalledWith('/api/chats/3', { title: 'Forecasts' });
    expect(document.querySelector('#chat-rename')).toBeNull();
  });

  it('Rename refuses an empty or too long name in the dialog, and shows the server\'s refusal', async () => {
    await mount();
    await openMenu(3);
    await click(buttonByText(document.body, 'Rename…'));
    await type(document.querySelector<HTMLInputElement>('#chat-rename')!, '   ');
    await click(buttonByText(document.body, 'Rename'));
    expect(document.querySelector('[role="alert"]')!.textContent).toBe('Enter a name.');
    await type(document.querySelector<HTMLInputElement>('#chat-rename')!, 'x'.repeat(65));
    await click(buttonByText(document.body, 'Rename'));
    expect(document.querySelector('[role="alert"]')!.textContent).toContain('64');
    expect(apiPatch).not.toHaveBeenCalled();
    apiPatch.mockRejectedValue(coded(400, 'bad name', 'invalid_chat'));
    await type(document.querySelector<HTMLInputElement>('#chat-rename')!, 'ok');
    await click(buttonByText(document.body, 'Rename'));
    expect(document.querySelector('[role="alert"]')!.textContent).toContain('bad name');
  });

  it('Open folder posts to the chat\'s folder and words the missing folder in a toast', async () => {
    apiPost.mockResolvedValue(undefined);
    await mount();
    await openMenu(3);
    await click(buttonByText(document.body, 'Open folder'));
    expect(apiPost).toHaveBeenCalledWith('/api/chats/3/open-folder', undefined);
    apiPost.mockRejectedValue(coded(409, 'gone', 'chat_folder_missing'));
    await openMenu(3);
    await click(buttonByText(document.body, 'Open folder'));
    expect(useAppStore.getState().toasts.some((t) => t.text.includes('folder is missing'))).toBe(true);
  });

  it('Delete asks first (the conversation, the files and the history go), then deletes and lets go of the chosen chat', async () => {
    apiDelete.mockImplementation(async () => {
      chats = chats.filter((c) => c.id !== 3);
      return { notes: [] };
    });
    await mount();
    await click(rowButton(3));
    await openMenu(3);
    await click(buttonByText(document.body, 'Delete'));
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain('Weather APIs');
    expect(dialog.textContent).toContain('files the chat made and its history');
    expect(apiDelete).not.toHaveBeenCalled();
    await click(buttonByText(dialog, 'Delete'));
    expect(apiDelete).toHaveBeenCalledWith('/api/chats/3');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(useAppStore.getState().developStandaloneId).toBeNull();
    expect(container.querySelector('[data-standalone-id="3"]')).toBeNull();
    expect(useAppStore.getState().toasts).toHaveLength(0);
  });

  it('Delete tells what stayed when the server could not remove it', async () => {
    apiDelete.mockResolvedValue({ notes: ['folder_link', 'transcripts_failed'] });
    await mount();
    await openMenu(4);
    await click(buttonByText(document.body, 'Delete'));
    await click(buttonByText(document.querySelector('[role="alertdialog"]')!, 'Delete'));
    const toast = useAppStore.getState().toasts.map((t) => t.text).join('\n');
    expect(toast).toContain('Deleted "New chat"');
    expect(toast).toContain('the folder is a link');
    expect(toast).toContain('the history couldn\'t be removed');
  });

  it('Delete of a chat that is gone already just closes', async () => {
    apiDelete.mockRejectedValue(coded(404, 'no chat', 'no_such_chat'));
    await mount();
    await openMenu(4);
    await click(buttonByText(document.body, 'Delete'));
    await click(buttonByText(document.querySelector('[role="alertdialog"]')!, 'Delete'));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });
});

// docs/design.md §98, §104: the narrow screen uses Chats (from outside they are hidden).
describe('on the narrow screen', () => {
  beforeEach(() => {
    useAppStore.setState({ windowWidth: 390, developNarrowView: 'list', developNarrowMenuOpen: false, developDiffOpen: false });
  });
  afterEach(() => {
    useAppStore.setState({ windowWidth: 1280, developNarrowView: 'list' });
  });

  const view = () => container.querySelector('[data-narrow-develop]')!.getAttribute('data-narrow-view');

  it('lists the chats and goes to the chat alone when one is chosen, naming it in the header, with no Changes and no "⋯"', async () => {
    await mount();
    expect(view()).toBe('list');
    expect(section().querySelectorAll('[data-standalone-id]')).toHaveLength(2);
    await click(rowButton(3));
    expect(view()).toBe('chat');
    expect(standaloneChat()!.getAttribute('data-chat')).toBe('3');
    const header = container.querySelector('[data-narrow-develop-header]')!;
    expect(header.textContent).toContain('Weather APIs');
    expect(header.querySelector('[data-narrow-develop-toggle]')).toBeNull();
    expect(header.querySelector('button[aria-label="Menu"], button[aria-expanded]')).toBeNull();
    expect(container.querySelector('[data-testid="terminal"]')).toBeNull();
  });

  it('goes back to the list with ←, keeps the choice, and a chat made with + opens on its chat', async () => {
    apiPost.mockImplementation(async () => {
      chats = [chat(9, ''), ...chats];
      return chat(9, '');
    });
    await mount();
    await click(rowButton(4));
    await click(container.querySelector('[data-narrow-develop-header] button')!);
    expect(view()).toBe('list');
    expect(useAppStore.getState().developStandaloneId).toBe(4);
    await click(section().querySelector('button[aria-label="New chat"]')!);
    expect(view()).toBe('chat');
    expect(standaloneChat()!.getAttribute('data-chat')).toBe('9');
    expect(container.querySelector('[data-narrow-develop-header]')!.textContent).toContain('New chat');
  });

  it('opens a chat from the Review bell on its chat, and the row\'s menu and dialogs work', async () => {
    await mount();
    act(() => useAppStore.getState().openStandaloneInDevelop(3));
    await settle();
    expect(view()).toBe('chat');
    expect(standaloneChat()!.getAttribute('data-chat')).toBe('3');
    await click(container.querySelector('[data-narrow-develop-header] button')!);
    await openMenu(3);
    await click(buttonByText(document.body, 'Rename…'));
    expect(document.querySelector('#chat-rename')).not.toBeNull();
    await click(buttonByText(document.body, 'Cancel'));
    await openMenu(3);
    await click(buttonByText(document.body, 'Delete'));
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
  });

  it('goes back to the list, not to the first worktree\'s chat, when the open chat disappears', async () => {
    await mount();
    await click(rowButton(3));
    expect(view()).toBe('chat');
    chats = chats.filter((c) => c.id !== 3);
    await act(async () => {
      await client.refetchQueries({ queryKey: ['standalone-chats', 'list'] });
    });
    await settle();
    expect(useAppStore.getState().developStandaloneId).toBeNull();
    expect(view()).toBe('list');
    expect(worktreeChat()).toBeNull();
  });

  it('is hidden from outside, narrow or not', async () => {
    const undo = overrideRemoteModeForStory(true);
    try {
      await mount();
      expect(container.querySelector('section[aria-label="Chats"]')).toBeNull();
    } finally {
      undo();
    }
  });
});

describe('a choice taken in from another window or tab (Issue #1550)', () => {
  const otherTabChooses = async (state: Record<string, unknown>) => {
    await act(async () => {
      localStorage.setItem('serpiff-ui-state', JSON.stringify({ state: { developSessionId: null, developChatId: null, developBotId: null, developStandaloneId: null, ...state }, version: useAppStore.persist.getOptions().version }));
      rehydrateFromOtherWindow();
    });
    await settle();
  };
  const chatReads = () => apiGet.mock.calls.filter(([p]) => p === '/api/chats').length;

  it('keeps a chat this window\'s list does not have yet, and reads the list again at once', async () => {
    await mount();
    const before = chatReads();
    chats = [...chats, chat(9, 'Fresh')];
    await otherTabChooses({ developStandaloneId: 9 });
    expect(chatReads()).toBeGreaterThan(before);
    expect(useAppStore.getState().developStandaloneId).toBe(9);
  });

  it('lets it go when the read after the choice still has no row', async () => {
    await mount();
    let answer!: (v: StandaloneChat[]) => void;
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/chats') return new Promise<StandaloneChat[]>((r) => (answer = r));
      if (path === '/api/repos') return repos;
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return [];
      if (path === '/api/bots') return bots;
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      throw new Error(`unexpected GET ${path}`);
    });
    await otherTabChooses({ developStandaloneId: 9 });
    expect(useAppStore.getState().developStandaloneId).toBe(9);
    await act(async () => {
      answer(chats);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().developStandaloneId).toBeNull();
  });

  it('keeps it when the read after the choice has the row', async () => {
    await mount();
    let answer!: (v: StandaloneChat[]) => void;
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/chats') return new Promise<StandaloneChat[]>((r) => (answer = r));
      if (path === '/api/repos') return repos;
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return [];
      if (path === '/api/bots') return bots;
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      throw new Error(`unexpected GET ${path}`);
    });
    await otherTabChooses({ developStandaloneId: 9 });
    await settle();
    expect(useAppStore.getState().developStandaloneId).toBe(9);
    await act(async () => {
      answer([...chats, chat(9, 'Fresh')]);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().developStandaloneId).toBe(9);
  });

  const replaceChatsRead = () => {
    const reads: Array<(v: StandaloneChat[]) => void> = [];
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/chats') return new Promise<StandaloneChat[]>((r) => reads.push(r));
      if (path === '/api/repos') return repos;
      if (path === '/api/sessions') return sessions;
      if (path === '/api/develop/status') return [];
      if (path === '/api/bots') return bots;
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      throw new Error(`unexpected GET ${path}`);
    });
    return reads;
  };

  it('keeps it when a poll that began before the choice answers without the row; the read the choice starts shows it', async () => {
    await mount();
    const reads = replaceChatsRead();
    await act(async () => {
      void client.refetchQueries({ queryKey: keys.standaloneChats() });
    });
    expect(reads).toHaveLength(1);
    await otherTabChooses({ developStandaloneId: 9 });
    expect(reads).toHaveLength(2);
    await act(async () => {
      reads[0](chats);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().developStandaloneId).toBe(9);
    await act(async () => {
      reads[1]([...chats, chat(9, 'Fresh')]);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().developStandaloneId).toBe(9);
  });

  it('keeps it when the very first read (no list yet) is under way at the choice, and reads the list once more', async () => {
    const reads = replaceChatsRead();
    await mount();
    expect(reads).toHaveLength(1);
    await otherTabChooses({ developStandaloneId: 9 });
    await act(async () => {
      reads[0](chats);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().developStandaloneId).toBe(9);
    expect(reads).toHaveLength(2);
    await act(async () => {
      reads[1]([...chats, chat(9, 'Fresh')]);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().developStandaloneId).toBe(9);
  });

  it('does not read the list of chats from outside, where it is not offered, with a chat saved', async () => {
    const undo = overrideRemoteModeForStory(true);
    try {
      useAppStore.setState({ developStandaloneId: 3 });
      await mount();
      expect(apiGet.mock.calls.filter(([p]) => p === '/api/chats')).toHaveLength(0);
    } finally {
      undo();
    }
  });
});
