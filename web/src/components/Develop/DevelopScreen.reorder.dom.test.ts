// @vitest-environment happy-dom
//
// Reordering the Develop list on the screen (Issue #1532, docs/design.md §59 「カードと並べ替え」): the order is written at once into the lists
// the screen reads, `PUT /api/develop/order` saves it, a failure puts the order back, and from outside / on the narrow screen nothing can be moved (§94, §98).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { overrideRemoteModeForStory } from '../../lib/remoteAccess';
import { resetDevelopScreenMemory } from '../../lib/developScreenMemory';
import { useAppStore } from '../../store';
import { DevelopScreen } from './DevelopScreen';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
}));
vi.mock('../ClaudeChat/ClaudeChat', () => ({
  BotChat: () => null,
  ClaudeChat: () => null,
}));
vi.mock('../Terminal/TerminalPanel', () => ({ TerminalPanel: () => null }));
vi.mock('../Sidebar/SidebarPanels', () => ({ SidebarPanels: () => null }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const repo = (id: number, name: string) => ({
  id,
  develop_position: null as number | null,
  path: `/r/${name}`,
  owner: 'noi',
  name,
  worktree_root: null,
  created_at: '2026-09-01T09:00:00Z',
  effective_worktree_root: '/w',
  develop_worktree_dir: `/d/${name}`,
  develop_worktree_dir_display: `~/d/${name}`,
  clone_branch: null,
  clone_session_id: null,
  clone_missing: false,
  display_path: `/r/${name}`,
  default_base_ref: 'origin/main',
  default_base_ref_source: 'origin_head',
  setup_script: null,
});

const worktree = (id: number, dir: string) => ({
  id,
  develop_position: null as number | null,
  repo_id: 1,
  kind: { type: 'local_branch', name: dir },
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

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let repos: ReturnType<typeof repo>[];
let sessions: ReturnType<typeof worktree>[];
let undo: (() => void) | undefined;

beforeEach(() => {
  localStorage.clear();
  repos = [repo(1, 'serpiff'), repo(2, 'other')];
  sessions = [worktree(1, 'a-one'), worktree(2, 'b-two'), worktree(3, 'c-three')];
  resetDevelopScreenMemory();
  apiGet.mockReset();
  apiPut.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/repos') return JSON.parse(JSON.stringify(repos));
    if (path === '/api/sessions') return JSON.parse(JSON.stringify(sessions));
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
    windowWidth: 1280,
    developNarrowView: 'list',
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
  undo = undefined;
  localStorage.clear();
  useAppStore.setState({ windowWidth: 1280 });
  vi.restoreAllMocks();
});

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
async function mount(remote = false) {
  undo = overrideRemoteModeForStory(remote);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(DevelopScreen)));
  });
  await settle();
}
const names = () => [...container.querySelectorAll('nav [data-worktree-card] [data-row-key]')].map((b) => b.getAttribute('title')!.split('/').pop());
const repoNames = () => [...container.querySelectorAll('nav [data-repo-card]')].map((s) => s.getAttribute('aria-label'));
const rowOf = (id: number) => container.querySelector<HTMLButtonElement>(`[data-worktree-card][data-session-id="${id}"] [data-row-key]`)!;
const toggle = (id: number) => container.querySelector<HTMLButtonElement>(`[data-repo-id="${id}"] h3 button`)!;
const status = () => container.querySelector('nav [role="status"]');
function altArrow(el: Element, key: 'ArrowUp' | 'ArrowDown') {
  return act(async () => void el.dispatchEvent(new KeyboardEvent('keydown', { key, altKey: true, bubbles: true, cancelable: true })));
}

describe('⌥↑ / ⌥↓ on the screen', () => {
  it('moves the card at once, saves it, keeps the focus on the same row, and says where it went', async () => {
    let finish!: () => void;
    apiPut.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            sessions = [{ ...sessions[0], develop_position: 1 }, { ...sessions[1], develop_position: 0 }, { ...sessions[2], develop_position: 2 }];
            resolve();
          };
        }),
    );
    await mount();
    expect(names()).toEqual(['a-one', 'b-two', 'c-three']);
    rowOf(1).focus();
    await altArrow(rowOf(1), 'ArrowDown');
    await settle();
    expect(apiPut).toHaveBeenCalledWith('/api/develop/order', { repo_id: 1, session_ids: [2, 1, 3] });
    // Before the server has answered.
    expect(names()).toEqual(['b-two', 'a-one', 'c-three']);
    expect(document.activeElement).toBe(rowOf(1));
    expect(status()!.textContent).toBe('Moved to 2 of 3');
    await act(async () => finish());
    await settle();
    expect(names()).toEqual(['b-two', 'a-one', 'c-three']);
    expect(document.activeElement).toBe(rowOf(1));
  });

  it('settles on the last order after a run of moves, saving one at a time and reading once at the end', async () => {
    const finishes: Array<() => void> = [];
    apiPut.mockImplementation(() => new Promise<void>((resolve) => finishes.push(resolve)));
    await mount();
    rowOf(1).focus();
    await altArrow(rowOf(1), 'ArrowDown');
    await settle();
    await altArrow(rowOf(1), 'ArrowDown');
    await settle();
    // The second move was worked out from the first one's order.
    expect(names()).toEqual(['b-two', 'c-three', 'a-one']);
    expect(apiPut).toHaveBeenCalledTimes(1);
    expect(apiPut).toHaveBeenLastCalledWith('/api/develop/order', { repo_id: 1, session_ids: [2, 1, 3] });
    const reads = () => apiGet.mock.calls.filter(([p]) => p === '/api/sessions').length;
    const before = reads();
    sessions = [{ ...sessions[0], develop_position: 2 }, { ...sessions[1], develop_position: 0 }, { ...sessions[2], develop_position: 1 }];
    await act(async () => finishes[0]());
    await settle();
    expect(apiPut).toHaveBeenCalledTimes(2);
    expect(apiPut).toHaveBeenLastCalledWith('/api/develop/order', { repo_id: 1, session_ids: [2, 3, 1] });
    // No read between the two saves.
    expect(reads()).toBe(before);
    await act(async () => finishes[1]());
    await settle();
    expect(reads()).toBe(before + 1);
    expect(names()).toEqual(['b-two', 'c-three', 'a-one']);
  });

  it('with the first save failing and the next one saved, ends on the server\'s order', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const finishes: Array<(ok: boolean) => void> = [];
    apiPut.mockImplementation(() => new Promise<void>((resolve, reject) => finishes.push((ok) => (ok ? resolve() : reject(new Error('boom'))))));
    await mount();
    rowOf(1).focus();
    await altArrow(rowOf(1), 'ArrowDown');
    await settle();
    await altArrow(rowOf(1), 'ArrowDown');
    await settle();
    await act(async () => finishes[0](false));
    await settle();
    expect(apiPut).toHaveBeenCalledTimes(2);
    sessions = [{ ...sessions[0], develop_position: 2 }, { ...sessions[1], develop_position: 0 }, { ...sessions[2], develop_position: 1 }];
    await act(async () => finishes[1](true));
    await settle();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(names()).toEqual(['b-two', 'c-three', 'a-one']);
  });

  it('puts the order back from what it was even when the read after a failed save fails too', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mount();
    apiPut.mockRejectedValue(new Error('offline'));
    const ok = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/sessions') throw new Error('offline');
      return ok(path);
    });
    await altArrow(rowOf(3), 'ArrowUp');
    await settle();
    expect(names()).toEqual(['a-one', 'b-two', 'c-three']);
  });

  it('puts the order back when the save fails, and says so on the console', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    apiPut.mockRejectedValue(new Error('boom'));
    await mount();
    await altArrow(rowOf(3), 'ArrowUp');
    await settle();
    expect(apiPut).toHaveBeenCalledWith('/api/develop/order', { repo_id: 1, session_ids: [1, 3, 2] });
    expect(names()).toEqual(['a-one', 'b-two', 'c-three']);
    expect(warn).toHaveBeenCalled();
  });

  it('moves a repository from its heading and saves the repositories\' order', async () => {
    apiPut.mockImplementation(async () => {
      repos = [{ ...repos[0], develop_position: 0 }, { ...repos[1], develop_position: 1 }];
    });
    sessions.push({ ...worktree(4, 'z-four'), repo_id: 2 });
    await mount();
    // No position yet: by name, `other` first.
    expect(repoNames()).toEqual(['other', 'serpiff']);
    toggle(2).focus();
    await altArrow(toggle(2), 'ArrowDown');
    await settle();
    expect(apiPut).toHaveBeenCalledWith('/api/develop/order', { repo_ids: [1, 2] });
    expect(repoNames()).toEqual(['serpiff', 'other']);
    expect(document.activeElement).toBe(toggle(2));
    expect(status()!.textContent).toBe('Moved to 2 of 2');
  });
});

describe('dragging on the screen', () => {
  it('drops the card and saves the order the pointer chose', async () => {
    apiPut.mockResolvedValue(undefined);
    await mount();
    const scroll = container.querySelector('[data-repo-card]')!.parentElement!;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const r = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 300, width: 300, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
      if (this === scroll) return r(0, 500);
      if (this.hasAttribute('data-worktree-card')) return r([...container.querySelectorAll('[data-worktree-card]')].indexOf(this) * 42, 40);
      if (this.hasAttribute('data-repo-card')) return r(0, 100);
      return r(0, 0);
    });
    const ev = (type: string, y: number) => new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: 20, clientY: y });
    // Only `serpiff` has worktrees here, so the cards are 0, 42 and 84 high for sessions 1, 2 and 3.
    await act(async () => void rowOf(1).dispatchEvent(ev('pointerdown', 10)));
    await act(async () => void document.dispatchEvent(ev('pointermove', 60)));
    await act(async () => void document.dispatchEvent(ev('pointermove', 200)));
    await act(async () => void document.dispatchEvent(ev('pointerup', 200)));
    await settle();
    expect(apiPut).toHaveBeenCalledWith('/api/develop/order', { repo_id: 1, session_ids: [2, 3, 1] });
  });
});

describe('where it is not offered', () => {
  async function nothingMoves() {
    expect(names()).toEqual(['a-one', 'b-two', 'c-three']);
    expect(status()).toBeNull();
    await altArrow(rowOf(1), 'ArrowDown');
    await altArrow(toggle(1), 'ArrowDown');
    const ev = (type: string, y: number) => new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: 20, clientY: y });
    await act(async () => void rowOf(1).dispatchEvent(ev('pointerdown', 10)));
    await act(async () => void document.dispatchEvent(ev('pointermove', 100)));
    expect(container.querySelector('[data-drop-line]')).toBeNull();
    await act(async () => void document.dispatchEvent(ev('pointerup', 100)));
    expect(apiPut).not.toHaveBeenCalled();
    expect(names()).toEqual(['a-one', 'b-two', 'c-three']);
  }

  it('from outside', async () => {
    await mount(true);
    await nothingMoves();
  });

  it('on the narrow screen', async () => {
    useAppStore.setState({ windowWidth: 390 });
    await mount();
    await nothingMoves();
  });
});
