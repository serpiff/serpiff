// @vitest-environment happy-dom
//
// The Bots section and a bot's chat in the Develop screen (docs/design.md §76): the section with or without bots and repositories, the marks,
// choosing a bot (the chat alone: no terminal, no rail), the saved choice (restored; let go of only once the list has been read to its end),
// the worktree rows and the bot taking each other's place, and the New bot / Delete dialogs.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import { overrideRemoteModeForStory } from '../../lib/remoteAccess';
import type { BotRecord } from '../../api/types';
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

const bot = (id: number, name: string, claude: BotRecord['claude'] = null, title = ''): BotRecord => ({
  id,
  name,
  folder: name,
  display: `~/serpiff/bots/${name}`,
  created_at: '2026-11-25T09:00:00Z',
  chat_id: id * 10,
  title,
  claude,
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
let bots: BotRecord[];
let botsRead: () => Promise<unknown>;

beforeEach(() => {
  sessions = [worktree(1, 'fix-login', 'noi/fix-login'), worktree(2, 'i55-callers', 'noi/i55')];
  repos = [REPO];
  bots = [bot(5, 'pr-watch'), bot(6, 'release')];
  botsRead = async () => bots;
  resetDevelopScreenMemory();
  apiGet.mockReset();
  apiPost.mockReset();
  apiPatch.mockReset();
  apiDelete.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/repos') return repos;
    if (path === '/api/sessions') return sessions;
    if (path === '/api/develop/status') return [];
    if (path === '/api/bots') return botsRead();
    if (path === '/api/chats') return [];
    if (/^\/api\/bots\/\d+\/schedules$/.test(path)) return [];
    if (/^\/api\/bots\/\d+\/memory$/.test(path)) return { files: [], tidy: { enabled: true, last_at: null, last_outcome: null, error: null, running: false } };
    if (/^\/api\/bots\/\d+\/github$/.test(path)) return { review_requested: false, ci_failed: false, ci_passed: false, comment: false, repos: 'all', checked_at: null, error: null };
    if (path === '/api/claude/usage') return { windows: [], received_at: null };
    throw new Error(`unexpected GET ${path}`);
  });
  useAppStore.setState({
    appMode: 'develop',
    developSessionId: null,
    developChatId: null,
    developBotId: null,
    developCreating: null,
    developListWidth: 260,
    developTerminalOpen: true,
    developOpenNonce: 0,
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

async function type(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const coded = (status: number, message: string, code: string) => new ApiError(status, message, undefined, undefined, undefined, undefined, code);

const botChat = () => container.querySelector('[data-testid="bot-chat"]');
const worktreeChat = () => container.querySelector('[data-testid="chat"]');
const botRow = (name: string) => container.querySelector(`[data-bot-id] button[title="~/serpiff/bots/${name}"]`)!;
const botRowOf = (id: number) => container.querySelector(`[data-bot-id="${id}"]`)!;
const buttonByText = (scope: ParentNode, text: string) => [...scope.querySelectorAll('button')].find((b) => b.textContent === text)!;

describe('Bots section', () => {
  it('lists the bots under a Bots heading with +, above the worktrees', async () => {
    await mount();
    const section = container.querySelector('section[aria-label="Bots"]')!;
    expect(section.textContent).toContain('Bots');
    expect(section.querySelector('button[aria-label="New bot"]')).not.toBeNull();
    expect([...section.querySelectorAll('[data-bot-id]')].map((r) => r.querySelector('button[title]')!.textContent)).toEqual(['pr-watchNew chat', 'releaseNew chat']);
    // Above the worktrees' heading, and under the Chats section (docs/design.md §104).
    const nav = container.querySelector('nav')!;
    expect(nav.children[0]).toBe(container.querySelector('section[aria-label="Chats"]'));
    expect(nav.children[1]).toBe(section);
  });

  it('draws the heading and + with no bot at all', async () => {
    bots = [];
    await mount();
    const section = container.querySelector('section[aria-label="Bots"]')!;
    expect(section.querySelector('button[aria-label="New bot"]')).not.toBeNull();
    expect(section.querySelectorAll('[data-bot-id]')).toHaveLength(0);
  });

  it('is usable with no repository: the empty screen asks for a repository, and a bot opens its chat all the same', async () => {
    repos = [];
    sessions = [];
    await mount();
    expect(container.textContent).toContain('No repositories yet');
    expect(container.querySelector('section[aria-label="Bots"] button[aria-label="New bot"]')).not.toBeNull();
    await click(botRow('release'));
    expect(botChat()!.getAttribute('data-bot')).toBe('6');
    expect(container.textContent).not.toContain('No repositories yet');
  });

  it('marks a row like a worktree (busy, permission, done) and the name line is the chat name once it has one', async () => {
    bots = [bot(5, 'a', 'busy'), bot(6, 'b', 'permission'), bot(7, 'c', 'done', 'Watch the PRs'), bot(8, 'd', 'idle')];
    await mount();
    const mark = (id: number) => botRowOf(id).querySelector('[aria-label]:not(button)');
    expect(mark(5)!.getAttribute('aria-label')).toBe('Claude is working');
    expect(mark(6)!.getAttribute('aria-label')).toBe('Claude is waiting for your answer');
    expect(mark(7)!.getAttribute('data-mark')).toBe('done');
    expect(mark(8)).toBeNull();
    expect(botRowOf(7).textContent).toContain('Watch the PRs');
  });
});

describe('bot avatars (docs/design.md §88)', () => {
  it('are 28px in a Bots row and 20px in the chat header, and a worktree row has none', async () => {
    bots = [{ ...bot(5, 'pr-watch'), icon: 'cat', color: 'pink' }, bot(6, 'release')];
    await mount();
    const rowTile = botRowOf(5).querySelector('[data-bot-avatar="tile"]')!;
    expect([rowTile.getAttribute('width'), rowTile.getAttribute('data-icon')]).toEqual(['28', 'cat']);
    expect(container.querySelector('button[title="/d/serpiff/i55-callers"]')!.closest('div')!.querySelector('[data-bot-avatar]')).toBeNull();
    // The 28px avatar sits right of the mark and left of the name's button.
    expect(rowTile.closest('span')!.nextElementSibling).toBe(botRow('pr-watch'));
    expect(container.querySelector('[title="~/serpiff/bots/pr-watch"] ~ [data-bot-avatar]')).toBeNull();
    await click(botRow('pr-watch'));
    const header = container.querySelector('span[title="~/serpiff/bots/pr-watch"]')!;
    const headerTile = header.previousElementSibling!.querySelector('[data-bot-avatar="tile"]')!;
    expect(headerTile.getAttribute('width')).toBe('20');
    expect(headerTile.getAttribute('data-icon')).toBe('cat');
  });
});

describe('choosing a bot', () => {
  it('shows the chat alone: no terminal, no rail, none for the keys', async () => {
    await mount();
    expect(worktreeChat()!.getAttribute('data-session')).toBe('1');
    expect(container.querySelector('[data-testid="terminal"]')).not.toBeNull();
    await click(botRow('pr-watch'));
    expect(botChat()!.getAttribute('data-bot')).toBe('5');
    expect(worktreeChat()).toBeNull();
    expect(container.querySelector('[data-testid="terminal"]')).toBeNull();
    expect(container.querySelector('[data-testid="panels"]')).toBeNull();
    const s = useAppStore.getState();
    expect([s.developBotId, s.developSessionId, s.developChatId]).toEqual([5, null, null]);
    // The terminal keys have no worktree to aim at.
    expect(s.developTerminalSession).toBeNull();
    expect(botRow('pr-watch').getAttribute('aria-current')).toBe('true');
    expect(container.querySelector('nav button[aria-current="true"][data-row-key]')).toBeNull();
    // The header names the bot.
    expect(container.querySelector('[title="~/serpiff/bots/pr-watch"]')!.textContent).toBeTruthy();
  });

  it('keeps the gear and the … button at the right end of the header while a bot is shown (no end group to push them)', async () => {
    await mount();
    await click(botRow('pr-watch'));
    expect(container.querySelector('[class*="headerEnd"]')).toBeNull();
    const gearWrap = container.querySelector('button[aria-label="Settings"]')!.parentElement!;
    expect(gearWrap.className).toContain('appMenuAlone');
  });

  it('is let go of by choosing a worktree row, and takes the row\'s place by choosing a bot again', async () => {
    await mount();
    await click(botRow('release'));
    expect(useAppStore.getState().developBotId).toBe(6);
    await click(container.querySelector('button[title="/d/serpiff/i55-callers"]')!);
    expect(worktreeChat()!.getAttribute('data-session')).toBe('2');
    expect(botChat()).toBeNull();
    expect([useAppStore.getState().developBotId, useAppStore.getState().developSessionId]).toEqual([null, 2]);
    await click(botRow('release'));
    expect([useAppStore.getState().developBotId, useAppStore.getState().developSessionId]).toEqual([6, null]);
    expect(botRow('release').getAttribute('aria-current')).toBe('true');
  });

  it('is let go of by every other way a worktree is chosen: an open from outside, a chat, the one just made', async () => {
    await mount();
    await click(botRow('pr-watch'));
    act(() => useAppStore.getState().openSessionInDevelop(2));
    await settle();
    expect([useAppStore.getState().developBotId, useAppStore.getState().developSessionId]).toEqual([null, 2]);
    expect(worktreeChat()!.getAttribute('data-session')).toBe('2');
    await click(botRow('pr-watch'));
    act(() => useAppStore.getState().openChatInDevelop(1, 11));
    await settle();
    expect([useAppStore.getState().developBotId, useAppStore.getState().developSessionId]).toEqual([null, 1]);
    await click(botRow('pr-watch'));
    act(() => useAppStore.getState().selectDevelopCreating('k', 'new-one', 1));
    expect([useAppStore.getState().developBotId, useAppStore.getState().developSessionId]).toEqual([null, null]);
    act(() => useAppStore.getState().openBotInDevelop(6));
    expect([useAppStore.getState().developBotId, useAppStore.getState().developCreating]).toEqual([6, null]);
    expect(useAppStore.getState().developOpenNonce).toBe(3);
  });

  it('does not let the first worktree take the choice while a bot is chosen, even once the lists are read', async () => {
    useAppStore.setState({ developBotId: 6 });
    await mount();
    expect(botChat()!.getAttribute('data-bot')).toBe('6');
    expect(useAppStore.getState().developSessionId).toBeNull();
    expect(worktreeChat()).toBeNull();
  });

  it('is restored: a saved bot opens after a restart', async () => {
    useAppStore.setState({ developBotId: 5 });
    await mount();
    expect(botChat()!.getAttribute('data-bot')).toBe('5');
    expect(botRow('pr-watch').getAttribute('aria-current')).toBe('true');
  });

  it('goes back to the first worktree row once the list has been read without the bot', async () => {
    useAppStore.setState({ developBotId: 99 });
    await mount();
    expect(botChat()).toBeNull();
    expect(useAppStore.getState().developBotId).toBeNull();
    expect(worktreeChat()!.getAttribute('data-session')).toBe('1');
    expect(useAppStore.getState().developSessionId).toBe(1);
  });

  it('is not given up while the list is still being read', async () => {
    let release: (v: BotRecord[]) => void = () => {};
    botsRead = () => new Promise<BotRecord[]>((resolve) => (release = resolve));
    useAppStore.setState({ developBotId: 5 });
    await mount();
    expect(useAppStore.getState().developBotId).toBe(5);
    expect(botChat()).toBeNull();
    expect(container.querySelector('main')!.textContent).toContain('Opening…');
    await act(async () => {
      release(bots);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(botChat()!.getAttribute('data-bot')).toBe('5');
  });

  it('is not given up when the list cannot be read: the chat is shown and the choice stays', async () => {
    botsRead = async () => {
      throw new ApiError(500, 'down');
    };
    useAppStore.setState({ developBotId: 5 });
    await mount();
    expect(useAppStore.getState().developBotId).toBe(5);
    expect(botChat()!.getAttribute('data-bot')).toBe('5');
    expect(worktreeChat()).toBeNull();
  });

  it('is not given up by a failed read after the list was read: the last list stays', async () => {
    useAppStore.setState({ developBotId: 5 });
    await mount();
    botsRead = async () => {
      throw new ApiError(500, 'down');
    };
    await act(async () => {
      await client.refetchQueries({ queryKey: ['bots', 'list'] });
    });
    expect(useAppStore.getState().developBotId).toBe(5);
    expect(botChat()!.getAttribute('data-bot')).toBe('5');
  });

  it('tells the keys a dialog is open while New bot, Edit or Delete is', async () => {
    await mount();
    await click(container.querySelector('button[aria-label="New bot"]')!);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(useAppStore.getState().developDialogOpen).toBe(true);
    await click(buttonByText(document, 'Cancel'));
    expect(useAppStore.getState().developDialogOpen).toBe(false);
    await click(container.querySelector('button[aria-label="Actions for release"]')!);
    await click([...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'Edit…')!);
    expect(useAppStore.getState().developDialogOpen).toBe(true);
    await click(buttonByText(document, 'Cancel'));
    await click(container.querySelector('button[aria-label="Actions for release"]')!);
    await click([...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'Delete')!);
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(useAppStore.getState().developDialogOpen).toBe(true);
  });
});

describe('Schedules (docs/design.md §77)', () => {
  const open = async (name: string) => {
    await click(container.querySelector(`button[aria-label="Actions for ${name}"]`)!);
    await click([...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'Schedules')!);
  };

  it('the menu entry opens the dialog of that bot, tells the server the owner has seen it, and tells the keys a dialog is open', async () => {
    apiPost.mockResolvedValue(undefined);
    await mount();
    await open('release');
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Schedules — release');
    expect(apiGet).toHaveBeenCalledWith('/api/bots/6/schedules');
    expect(apiPost).toHaveBeenCalledWith('/api/bots/6/schedules/seen', undefined);
    expect(useAppStore.getState().developDialogOpen).toBe(true);
    await click(buttonByText(dialog, 'Close'));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(useAppStore.getState().developDialogOpen).toBe(false);
  });

  it('shows a warning on a row whose scheduled run failed, and it goes once the bot list says so after Schedules is opened', async () => {
    apiPost.mockImplementation(async (path) => {
      if (path.endsWith('/schedules/seen')) bots = bots.map((b) => (b.id === 6 ? { ...b, schedule_alert: false } : b));
      return undefined;
    });
    bots = [bot(5, 'pr-watch'), { ...bot(6, 'release'), schedule_alert: true, schedules: 2 }];
    await mount();
    expect(botRowOf(5).querySelector('[data-schedule-alert]')).toBeNull();
    const mark = botRowOf(6).querySelector('[data-schedule-alert]')!;
    expect(mark.getAttribute('aria-label')).toBe('A scheduled run, a worker report, GitHub events, the memory tidy-up or a look around failed to be handled');
    await open('release');
    await settle();
    await click(buttonByText(document, 'Close'));
    await act(async () => {
      await client.refetchQueries({ queryKey: ['bots', 'list'] });
    });
    expect(botRowOf(6).querySelector('[data-schedule-alert]')).toBeNull();
  });
});

describe('GitHub (docs/design.md §81)', () => {
  it('the menu entry opens the dialog of that bot and tells the keys a dialog is open', async () => {
    await mount();
    await click(container.querySelector('button[aria-label="Actions for release"]')!);
    await click([...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'GitHub…')!);
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('GitHub — release');
    expect(useAppStore.getState().developDialogOpen).toBe(true);
    await click(buttonByText(dialog, 'Cancel'));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(useAppStore.getState().developDialogOpen).toBe(false);
  });
});

describe('Look around (docs/design.md §84)', () => {
  it('the menu entry opens the dialog of that bot and tells the keys a dialog is open', async () => {
    await mount();
    await click(container.querySelector('button[aria-label="Actions for release"]')!);
    await click([...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'Look around…')!);
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Look around — release');
    expect(useAppStore.getState().developDialogOpen).toBe(true);
  });
});

describe('Memory (docs/design.md §84)', () => {
  it('the menu entry opens the dialog of that bot and tells the keys a dialog is open', async () => {
    await mount();
    await click(container.querySelector('button[aria-label="Actions for release"]')!);
    await click([...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'Memory…')!);
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Memory — release');
    expect(useAppStore.getState().developDialogOpen).toBe(true);
  });
});

describe('the row menu', () => {
  const menu = async (name: string, item: string) => {
    await click(container.querySelector(`button[aria-label="Actions for ${name}"]`)!);
    const items = [...document.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent);
    expect(items).toEqual(['Schedules', 'GitHub…', 'Look around…', 'Memory…', 'Edit…', 'Open folder', 'New chat', 'Delete']);
    await click([...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === item)!);
  };

  it('Open folder posts to the bot\'s open-folder', async () => {
    apiPost.mockResolvedValue(undefined);
    await mount();
    await menu('release', 'Open folder');
    expect(apiPost).toHaveBeenCalledWith('/api/bots/6/open-folder', undefined);
  });

  it('New chat deletes the bot\'s chat, and a failure is a toast', async () => {
    apiDelete.mockResolvedValue(undefined);
    await mount();
    await menu('pr-watch', 'New chat');
    expect(apiDelete).toHaveBeenCalledWith('/api/bots/5/claude');
    apiDelete.mockRejectedValue(new Error('boom'));
    await menu('pr-watch', 'New chat');
    expect(useAppStore.getState().toasts.some((t) => t.text.includes("Couldn't start a new chat (boom)"))).toBe(true);
  });

  it('Edit patches the name and the list shows it', async () => {
    apiPatch.mockImplementation(async (_path, body) => {
      bots = bots.map((b) => (b.id === 6 ? { ...b, name: (body as { name: string }).name } : b));
      return bots[1];
    });
    await mount();
    await menu('release', 'Edit…');
    const input = document.getElementById('bot-edit') as HTMLInputElement;
    expect(input.value).toBe('release');
    await type(input, '  ship it  ');
    await act(async () => {
      document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await settle();
    expect(apiPatch).toHaveBeenCalledWith('/api/bots/6', { name: 'ship it' });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('[data-bot-id="6"]')!.textContent).toContain('ship it');
  });
});

describe('New bot', () => {
  const open = async () => {
    await mount();
    await click(container.querySelector('button[aria-label="New bot"]')!);
  };
  const fill = async (name: string, purpose: string) => {
    await type(document.getElementById('bot-name') as HTMLInputElement, name);
    await type(document.getElementById('bot-purpose') as HTMLTextAreaElement, purpose);
  };
  const submit = async () => {
    await act(async () => {
      document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await settle();
  };
  const alertText = () => document.querySelector('[role="dialog"] [role="alert"]')?.textContent ?? null;

  it('asks for both fields and their limits before sending anything', async () => {
    await open();
    await submit();
    expect(alertText()).toBe('Enter a name.');
    await fill('x'.repeat(65), 'p');
    await submit();
    expect(alertText()).toBe('The name can be up to 64 characters.');
    await fill('x'.repeat(64), '');
    await submit();
    expect(alertText()).toBe('Enter a purpose.');
    await fill('x', 'p'.repeat(1001));
    await submit();
    expect(alertText()).toBe('The purpose can be up to 1000 characters (now 1001).');
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('counts characters, not UTF-16 units, after cutting the ends', async () => {
    apiPost.mockResolvedValue({ ...bot(9, 'n'), notes: [] });
    await open();
    await fill(`  ${'あ'.repeat(64)}  `, `${'😀'.repeat(1000)}`);
    await submit();
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it('counts a kept line break as a character and does not count the blank lines squeezed away', async () => {
    apiPost.mockResolvedValue({ ...bot(9, 'n'), notes: [] });
    await open();
    await fill('n', `${'a'.repeat(500)}\n${'b'.repeat(500)}`);
    await submit();
    expect(alertText()).toBe('The purpose can be up to 1000 characters (now 1001).');
    expect(apiPost).not.toHaveBeenCalled();
    // 500 + 1 + 499 = 1000 once the blank lines are one break; with them left in it would be over.
    await fill('n', `${'a'.repeat(500)}\r\n\n \n\r\n${'b'.repeat(499)}`);
    await submit();
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it('shows the character count past 800, marks the purpose invalid past 1000 and says so once', async () => {
    await open();
    const purpose = document.getElementById('bot-purpose')!;
    const count = () => document.getElementById('bot-purpose-count')?.textContent || null;
    await type(purpose as HTMLTextAreaElement, 'p'.repeat(800));
    expect(count()).toBeNull();
    await type(purpose as HTMLTextAreaElement, 'p'.repeat(830));
    expect(count()).toBe('830/1000');
    expect(purpose.getAttribute('aria-describedby')).toContain('bot-purpose-count');
    expect(purpose.getAttribute('aria-invalid')).toBeNull();
    const live = () => document.querySelector('[role="dialog"] [role="status"]')!.textContent;
    expect(live()).toBe('');
    await type(purpose as HTMLTextAreaElement, 'p'.repeat(1001));
    expect(count()).toBe('1001/1000');
    expect(purpose.getAttribute('aria-invalid')).toBe('true');
    expect(live()).toBe('Over the limit of 1000 characters.');
    await type(purpose as HTMLTextAreaElement, 'p'.repeat(5));
    expect(count()).toBeNull();
    expect(purpose.getAttribute('aria-describedby')).not.toContain('bot-purpose-count');
  });

  describe('the Purpose keys', () => {
    const purposeKey = async (init: KeyboardEventInit) => {
      const e = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
      await act(async () => void document.getElementById('bot-purpose')!.dispatchEvent(e));
      await settle();
      return e;
    };
    const ready = async () => {
      apiPost.mockResolvedValue({ ...bot(9, 'n'), notes: [] });
      await open();
      await fill('n', 'one\ntwo');
    };

    it('leaves Enter alone (a line break) and does not create', async () => {
      await ready();
      const e = await purposeKey({});
      expect(e.defaultPrevented).toBe(false);
      expect(apiPost).not.toHaveBeenCalled();
    });

    it.each([
      ['Cmd+Enter', { metaKey: true }],
      ['Ctrl+Enter', { ctrlKey: true }],
    ])('creates on %s with the line break kept', async (_name, init) => {
      await ready();
      await purposeKey(init);
      expect(apiPost).toHaveBeenCalledWith('/api/bots', { name: 'n', purpose: 'one\ntwo' });
    });

    it.each([
      ['isComposing', { isComposing: true }],
      ['keyCode 229', { keyCode: 229 }],
    ])('ignores Cmd+Enter while an IME conversion is being confirmed (%s)', async (_name, init) => {
      await ready();
      await purposeKey({ metaKey: true, ...init });
      expect(apiPost).not.toHaveBeenCalled();
    });

    it('still creates from the Name field with Enter', async () => {
      await ready();
      await act(async () => {
        document.getElementById('bot-name')!.closest('form')!.requestSubmit();
      });
      await settle();
      expect(apiPost).toHaveBeenCalledTimes(1);
    });
  });

  it('makes the bot, reads the list and chooses it', async () => {
    apiPost.mockImplementation(async () => {
      bots = [...bots, bot(9, 'triage')];
      return { ...bots[2], notes: [] };
    });
    await open();
    await fill(' triage ', ' Sort the new issues ');
    await submit();
    expect(apiPost).toHaveBeenCalledWith('/api/bots', { name: 'triage', purpose: 'Sort the new issues' });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(useAppStore.getState().developBotId).toBe(9);
    expect(botChat()!.getAttribute('data-bot')).toBe('9');
  });

  it('says a taken name (409 name_taken), a folder that is not ours (409 path_exists) and a 400, and stays open', async () => {
    await open();
    await fill('release', 'p');
    apiPost.mockRejectedValueOnce(coded(409, 'a bot named release exists', 'name_taken'));
    await submit();
    expect(alertText()).toBe('Another bot has this name already.');
    apiPost.mockRejectedValueOnce(coded(409, 'exists', 'path_exists'));
    await submit();
    expect(alertText()).toContain('isn\'t a serpiff bot\'s folder');
    apiPost.mockRejectedValueOnce(coded(400, 'the purpose must not have control characters', 'invalid_bot'));
    await submit();
    expect(alertText()).toBe("The name or the purpose can't be used: the purpose must not have control characters");
    // Only the field concerned is marked, and the alert is tied to it.
    const name = document.getElementById('bot-name')!;
    const purpose = document.getElementById('bot-purpose')!;
    expect(name.getAttribute('aria-invalid')).toBeNull();
    expect(purpose.getAttribute('aria-invalid')).toBe('true');
    expect(purpose.getAttribute('aria-describedby')).toContain('bot-error');
    expect(name.getAttribute('aria-describedby')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(useAppStore.getState().developBotId).toBeNull();
  });

  it('tells that an existing folder was taken over', async () => {
    apiPost.mockResolvedValue({ ...bot(9, 'old'), notes: ['folder_adopted'] });
    await open();
    await fill('old', 'unused');
    await submit();
    const toast = useAppStore.getState().toasts.find((t) => t.text.includes('Took over'));
    expect(toast?.text).toBe('Took over the existing folder ~/serpiff/bots/old. Its SOUL.md and MEMORY.md were kept as they are, and the purpose you wrote was not used.');
  });
});

describe('Delete bot', () => {
  const openDelete = async (name: string) => {
    await click(container.querySelector(`button[aria-label="Actions for ${name}"]`)!);
    await click([...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'Delete')!);
  };
  const confirm = async () => click(buttonByText(document.querySelector('[role="alertdialog"]')!, 'Delete'));

  it('keeps the folder by default, and says so', async () => {
    apiDelete.mockImplementation(async () => {
      bots = bots.filter((b) => b.id !== 6);
      return { notes: [] };
    });
    await mount();
    await openDelete('release');
    const checkbox = document.querySelector('[role="alertdialog"] input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(document.querySelector('[data-testid="bot-folder-note"]')!.textContent).toBe('The folder ~/serpiff/bots/release stays, with its SOUL.md and memory.');
    await confirm();
    expect(apiDelete).toHaveBeenCalledWith('/api/bots/6');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(container.querySelector('[data-bot-id="6"]')).toBeNull();
  });

  it('with the folder: says the memory goes too, sends remove_folder=1 and tells a folder that was kept', async () => {
    apiDelete.mockImplementation(async () => {
      bots = bots.filter((b) => b.id !== 6);
      return { notes: ['not_managed', 'in_use'] };
    });
    await mount();
    await openDelete('release');
    await click(document.querySelector('[role="alertdialog"] input[type="checkbox"]')!);
    expect(document.querySelector('[data-testid="bot-folder-note"]')!.textContent).toContain("deleted with the bot's memory (MEMORY.md and memory/)");
    await confirm();
    expect(apiDelete).toHaveBeenCalledWith('/api/bots/6?remove_folder=1');
    const toast = useAppStore.getState().toasts.find((t) => t.text.includes('its folder stays'))!;
    expect(toast.text).toBe('Deleted "release", but its folder stays: its CLAUDE.md has no mark of serpiff\'s. another bot uses it.');
  });

  it('lets go of the chosen bot and falls back to a worktree row', async () => {
    apiDelete.mockImplementation(async () => {
      bots = bots.filter((b) => b.id !== 5);
      return { notes: [] };
    });
    await mount();
    await click(botRow('pr-watch'));
    await openDelete('pr-watch');
    await confirm();
    expect(useAppStore.getState().developBotId).toBeNull();
    expect(botChat()).toBeNull();
    expect(worktreeChat()!.getAttribute('data-session')).toBe('1');
  });

  it('says a failure and stays open', async () => {
    apiDelete.mockRejectedValue(new Error('locked'));
    await mount();
    await openDelete('release');
    await confirm();
    expect(document.querySelector('[role="alertdialog"] [role="alert"]')!.textContent).toBe("Couldn't delete the bot (locked)");
  });
});

describe('what a bot does not do (review fixes)', () => {
  const deferred = <T>() => {
    let resolve: (v: T) => void = () => {};
    let reject: (e: unknown) => void = () => {};
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const submitForm = async () => {
    await act(async () => {
      document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await settle();
  };
  const menuItem = async (name: string, item: string) => {
    await click(container.querySelector(`button[aria-label="Actions for ${name}"]`)!);
    await click([...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === item)!);
  };

  it('keeps the same chat while the list that was never read is read again (no new connection every poll)', async () => {
    let calls = 0;
    botsRead = async () => {
      calls += 1;
      if (calls === 1) throw new ApiError(500, 'down');
      return new Promise<BotRecord[]>(() => {});
    };
    useAppStore.setState({ developBotId: 5 });
    await mount();
    const before = botChat();
    expect(before!.getAttribute('data-bot')).toBe('5');
    // The 2nd read is under way (pending, with no error): the chat is the same element, not dropped.
    await act(async () => {
      void client.refetchQueries({ queryKey: ['bots', 'list'] });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(calls).toBe(2);
    expect(botChat()).toBe(before);
  });

  it('does not choose the new bot when the dialog is gone by the time the answer comes (an open from outside), but still tells a folder taken over', async () => {
    const post = deferred<unknown>();
    apiPost.mockReturnValue(post.promise);
    await mount();
    await click(container.querySelector('button[aria-label="New bot"]')!);
    await type(document.getElementById('bot-name') as HTMLInputElement, 'old');
    await type(document.getElementById('bot-purpose') as HTMLTextAreaElement, 'p');
    await submitForm();
    expect(apiPost).toHaveBeenCalledTimes(1);
    act(() => useAppStore.getState().openSessionInDevelop(2));
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    bots = [...bots, bot(9, 'old')];
    await act(async () => {
      post.resolve({ ...bot(9, 'old'), notes: ['folder_adopted'] });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect([useAppStore.getState().developBotId, useAppStore.getState().developSessionId]).toEqual([null, 2]);
    expect(useAppStore.getState().toasts.some((t) => t.text.includes('Took over'))).toBe(true);
  });

  it('a late answer of Edit or Delete does not close the dialog of another bot', async () => {
    const patch = deferred<unknown>();
    apiPatch.mockReturnValue(patch.promise);
    await mount();
    await menuItem('release', 'Edit…');
    await type(document.getElementById('bot-edit') as HTMLInputElement, 'ship it');
    await submitForm();
    act(() => useAppStore.getState().openSessionInDevelop(2));
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await menuItem('pr-watch', 'Edit…');
    expect((document.getElementById('bot-edit') as HTMLInputElement).value).toBe('pr-watch');
    await act(async () => {
      patch.resolve(bots[1]);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect((document.getElementById('bot-edit') as HTMLInputElement).value).toBe('pr-watch');

    await click(buttonByText(document, 'Cancel'));
    const del = deferred<unknown>();
    apiDelete.mockReturnValue(del.promise);
    await menuItem('release', 'Delete');
    await click(buttonByText(document.querySelector('[role="alertdialog"]')!, 'Delete'));
    act(() => useAppStore.getState().openSessionInDevelop(1));
    await settle();
    await menuItem('pr-watch', 'Delete');
    expect(document.querySelector('[role="alertdialog"]')!.textContent).toContain('pr-watch');
    await act(async () => {
      del.resolve({ notes: [] });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(document.querySelector('[role="alertdialog"]')!.textContent).toContain('pr-watch');
  });

  it('tells "deleted, the folder was not there" for a missing folder, not that it stays', async () => {
    apiDelete.mockImplementation(async () => {
      bots = bots.filter((b) => b.id !== 6);
      return { notes: ['missing'] };
    });
    await mount();
    await menuItem('release', 'Delete');
    await click(document.querySelector('[role="alertdialog"] input[type="checkbox"]')!);
    await click(buttonByText(document.querySelector('[role="alertdialog"]')!, 'Delete'));
    expect(useAppStore.getState().toasts.some((t) => t.text === 'Deleted "release". Its folder was not there to begin with.')).toBe(true);
  });

  it('closes a dialog on 404 no_such_bot (deleted elsewhere) and reads the list again', async () => {
    apiDelete.mockRejectedValue(coded(404, 'no such bot', 'no_such_bot'));
    await mount();
    await menuItem('release', 'Delete');
    const reads = apiGet.mock.calls.filter(([p]) => p === '/api/bots').length;
    await click(buttonByText(document.querySelector('[role="alertdialog"]')!, 'Delete'));
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(apiGet.mock.calls.filter(([p]) => p === '/api/bots').length).toBeGreaterThan(reads);
    // New chat on a bot that is gone says nothing.
    const toasts = useAppStore.getState().toasts.length;
    await menuItem('pr-watch', 'New chat');
    expect(useAppStore.getState().toasts).toHaveLength(toasts);
  });

  it('words open-folder\'s refusals', async () => {
    await mount();
    apiPost.mockRejectedValueOnce(coded(409, 'The bot\'s folder is missing: /x', 'bot_folder_missing'));
    await menuItem('release', 'Open folder');
    apiPost.mockRejectedValueOnce(coded(500, '`open` failed: exit 1', 'open_failed'));
    await menuItem('release', 'Open folder');
    const texts = useAppStore.getState().toasts.map((t) => t.text);
    expect(texts).toContain("The bot's folder is missing. Put it back, or delete the bot.");
    expect(texts).toContain("Couldn't open the folder in the file manager (`open` failed: exit 1)");
  });

  it('forgets the unsent text and the conversations of a bot that is gone', async () => {
    const { readDraft, writeDraft } = await import('../../lib/chatDrafts');
    writeDraft('bot:99', 'unsent', []);
    client.setQueryData(['bot-claude-sessions', 99], []);
    useAppStore.setState({ developBotId: 99 });
    await mount();
    expect(useAppStore.getState().developBotId).toBeNull();
    expect(readDraft('bot:99')).toBeUndefined();
    expect(client.getQueryData(['bot-claude-sessions', 99])).toBeUndefined();
  });

  it('sends one New chat for a quick second press', async () => {
    const del = deferred<unknown>();
    apiDelete.mockReturnValue(del.promise);
    await mount();
    await menuItem('release', 'New chat');
    await menuItem('release', 'New chat');
    expect(apiDelete).toHaveBeenCalledTimes(1);
    await act(async () => {
      del.resolve(undefined);
      await new Promise((r) => setTimeout(r, 10));
    });
    await menuItem('release', 'New chat');
    expect(apiDelete).toHaveBeenCalledTimes(2);
  });

  it('chosen while a worktree with a pull request and its Changes are open: no rail, no Changes, no panel keys; the worktree brings them back', async () => {
    sessions = [{ ...(worktree(1, 'fix-login', 'noi/fix-login') as object), branch_pr: { number: 12, title: 'Twelve', state: 'open', head_sha: 'c'.repeat(40) } }];
    useAppStore.setState({ developSessionId: 1, developDiffOpen: true });
    // The Changes' snapshot is asked for by a POST.
    apiPost.mockResolvedValue({ base_sha: 'b'.repeat(40), tree_sha: 't'.repeat(40), files: 0 });
    await mount();
    expect(container.querySelector('[data-testid="panels"]')).not.toBeNull();
    expect(useAppStore.getState().developPanelAvailable).toBe(true);
    expect(container.querySelector('[data-develop-changes]')).not.toBeNull();
    await click(botRow('pr-watch'));
    expect(botChat()).not.toBeNull();
    expect(container.querySelector('[data-testid="panels"]')).toBeNull();
    expect(container.querySelector('[data-develop-changes]')).toBeNull();
    expect(useAppStore.getState().developPanelAvailable).toBe(false);
    expect(useAppStore.getState().developTerminalSession).toBeNull();
    await click(container.querySelector('button[title="/d/serpiff/fix-login"]')!);
    expect(container.querySelector('[data-testid="panels"]')).not.toBeNull();
  });

  it('is not pulled back by a default-branch row whose session is still being made, or an add-session whose answer is late', async () => {
    sessions = [worktree(1, 'fix-login', 'noi/fix-login')];
    repos = [{ ...REPO, clone_branch: 'main', clone_session_id: null }];
    const made = deferred<unknown>();
    apiPost.mockReturnValue(made.promise);
    await mount();
    await click(container.querySelector('nav button[title="/r"]')!);
    expect(container.querySelector('main')!.textContent).toBe('Opening…');
    await click(botRow('release'));
    expect(botChat()!.getAttribute('data-bot')).toBe('6');
    await act(async () => {
      made.resolve({ ...worktree(9, '', 'main'), worktree_path: '/r', worktree_mode: 'external', notes: [] });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect([useAppStore.getState().developBotId, useAppStore.getState().developSessionId]).toEqual([6, null]);
    expect(botChat()!.getAttribute('data-bot')).toBe('6');

    const added = deferred<unknown>();
    apiPost.mockReset();
    apiPost.mockReturnValue(added.promise);
    await click(container.querySelector('button[aria-label="New session in fix-login"]')!);
    await click(botRow('release'));
    await act(async () => {
      added.resolve(55);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect([useAppStore.getState().developBotId, useAppStore.getState().developChatId]).toEqual([6, null]);
    expect(botChat()).not.toBeNull();
  });

  it('keeps each bot\'s New chat apart: B pressed while A is answered does not leave A stuck, and A\'s failure is told', async () => {
    const a = deferred<unknown>();
    apiDelete.mockImplementation((path) => (path === '/api/bots/5/claude' ? a.promise : Promise.resolve(undefined)));
    await mount();
    await menuItem('pr-watch', 'New chat');
    await menuItem('release', 'New chat');
    expect(apiDelete.mock.calls.map(([p]) => p)).toEqual(['/api/bots/5/claude', '/api/bots/6/claude']);
    useAppStore.setState({ toasts: [] });
    await act(async () => {
      a.reject(new Error('boom'));
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().toasts.map((t) => t.text)).toContain("Couldn't start a new chat (boom)");
    apiDelete.mockResolvedValue(undefined);
    await menuItem('pr-watch', 'New chat');
    expect(apiDelete.mock.calls.filter(([p]) => p === '/api/bots/5/claude')).toHaveLength(2);
  });

  it('tells the open-folder failure of each bot, whichever was pressed last', async () => {
    const a = deferred<unknown>();
    apiPost.mockImplementation((path) => (path === '/api/bots/5/open-folder' ? a.promise : Promise.resolve(undefined)));
    await mount();
    await menuItem('pr-watch', 'Open folder');
    await menuItem('release', 'Open folder');
    useAppStore.setState({ toasts: [] });
    await act(async () => {
      a.reject(coded(409, 'x', 'bot_folder_missing'));
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().toasts.map((t) => t.text)).toContain("The bot's folder is missing. Put it back, or delete the bot.");
  });

  it('a Delete that finds the bot gone already also clears its unsent text and conversations', async () => {
    const { readDraft, writeDraft } = await import('../../lib/chatDrafts');
    writeDraft('bot:6', 'unsent', []);
    apiDelete.mockRejectedValue(coded(404, 'no such bot', 'no_such_bot'));
    await mount();
    client.setQueryData(['bot-claude-sessions', 6], []);
    await menuItem('release', 'Delete');
    await click(buttonByText(document.querySelector('[role="alertdialog"]')!, 'Delete'));
    expect(readDraft('bot:6')).toBeUndefined();
    expect(client.getQueryData(['bot-claude-sessions', 6])).toBeUndefined();
  });
});

describe('a choice taken in from another window or tab (Issue #1550)', () => {
  // What the other tab wrote to the shared key (all four selections, as its store saves them), taken in as the storage event does.
  const otherTabChooses = async (state: Record<string, unknown>) => {
    await act(async () => {
      localStorage.setItem('serpiff-ui-state', JSON.stringify({ state: { developSessionId: null, developChatId: null, developBotId: null, developStandaloneId: null, ...state }, version: useAppStore.persist.getOptions().version }));
      rehydrateFromOtherWindow();
    });
    await settle();
  };
  const botReads = () => apiGet.mock.calls.filter(([p]) => p === '/api/bots').length;

  it('keeps a bot this window\'s list does not have yet, which the list read after the choice then shows', async () => {
    await mount();
    // The other tab made bot 7; this window's list (read before) has no row for it, and the read after the choice has.
    const before = botReads();
    bots = [...bots, bot(7, 'new-bot')];
    // The list the screen has when the choice comes in is the old one; the read the choice starts is what shows the row.
    await otherTabChooses({ developBotId: 7 });
    expect(useAppStore.getState().developBotId).toBe(7);
    expect(botReads()).toBeGreaterThan(before);
    expect(botChat()?.getAttribute('data-bot')).toBe('7');
  });

  it('keeps it even when the first read after the choice is slow, and lets it go when that read still has no row', async () => {
    await mount();
    let answer!: (v: BotRecord[]) => void;
    botsRead = () => new Promise<BotRecord[]>((r) => (answer = r));
    await otherTabChooses({ developBotId: 7 });
    expect(useAppStore.getState().developBotId).toBe(7);
    await act(async () => {
      answer(bots);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().developBotId).toBeNull();
  });

  it('keeps it through the stale list that was read before the choice, whatever settles first', async () => {
    await mount();
    // The list says "settled" with no row 7 the whole time up to the choice: nothing may drop the choice before the new read comes.
    let answer!: (v: BotRecord[]) => void;
    botsRead = () => new Promise<BotRecord[]>((r) => (answer = r));
    await otherTabChooses({ developBotId: 7 });
    await settle();
    expect(useAppStore.getState().developBotId).toBe(7);
    await act(async () => {
      answer([...bots, bot(7, 'new-bot')]);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().developBotId).toBe(7);
    expect(botChat()?.getAttribute('data-bot')).toBe('7');
  });

  it('keeps it when a poll that began before the choice answers without the row; the read the choice starts shows it', async () => {
    await mount();
    const reads: Array<(v: BotRecord[]) => void> = [];
    botsRead = () => new Promise<BotRecord[]>((r) => reads.push(r));
    // A poll is under way (it began before the choice).
    await act(async () => {
      void client.refetchQueries({ queryKey: keys.bots() });
    });
    expect(reads).toHaveLength(1);
    await otherTabChooses({ developBotId: 7 });
    expect(reads).toHaveLength(2);
    await act(async () => {
      reads[0](bots);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().developBotId).toBe(7);
    await act(async () => {
      reads[1]([...bots, bot(7, 'new-bot')]);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().developBotId).toBe(7);
    expect(botChat()?.getAttribute('data-bot')).toBe('7');
  });

  it('keeps it when the very first read (no list yet) is under way at the choice: that read began before it, so the list is read once more', async () => {
    const reads: Array<(v: BotRecord[]) => void> = [];
    botsRead = () => new Promise<BotRecord[]>((r) => reads.push(r));
    await mount();
    expect(reads).toHaveLength(1);
    await otherTabChooses({ developBotId: 7 });
    await act(async () => {
      reads[0](bots);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().developBotId).toBe(7);
    expect(reads).toHaveLength(2);
    await act(async () => {
      reads[1]([...bots, bot(7, 'new-bot')]);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().developBotId).toBe(7);
  });

  it('lets it go when the second read after a choice made during the very first read has no row either', async () => {
    const reads: Array<(v: BotRecord[]) => void> = [];
    botsRead = () => new Promise<BotRecord[]>((r) => reads.push(r));
    await mount();
    await otherTabChooses({ developBotId: 7 });
    await act(async () => {
      reads[0](bots);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().developBotId).toBe(7);
    expect(reads).toHaveLength(2);
    await act(async () => {
      reads[1](bots);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useAppStore.getState().developBotId).toBeNull();
  });

  it('lets a chosen bot go when a later read no longer has it', async () => {
    await mount();
    await click(botRow('pr-watch'));
    expect(useAppStore.getState().developBotId).toBe(5);
    bots = [bot(6, 'release')];
    await act(async () => {
      await client.refetchQueries({ queryKey: keys.bots() });
    });
    await settle();
    expect(useAppStore.getState().developBotId).toBeNull();
  });

  it('does not read the list of bots from outside, where it is not offered, with a bot saved', async () => {
    const undo = overrideRemoteModeForStory(true);
    try {
      useAppStore.setState({ developBotId: 5 });
      await mount();
      expect(apiGet.mock.calls.filter(([p]) => p === '/api/bots')).toHaveLength(0);
    } finally {
      undo();
    }
  });
});
