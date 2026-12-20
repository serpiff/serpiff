// @vitest-environment happy-dom
//
// The Develop screen's Changes (docs/design.md §69 「画面」): the header toggle, the band (range, summary, Refresh), the diff in
// the place of the chat with the chat left mounted, the empty and failure states, the right rail's panels and the retakes.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { WorktreeChanges } from '../../api/types';
import { resetDevelopScreenMemory } from '../../lib/developScreenMemory';
import { useDiffSource } from '../../lib/diffSource';
import { useAppStore } from '../../store';
import { DevelopScreen } from './DevelopScreen';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));
vi.mock('../ClaudeChat/ClaudeChat', () => ({
  ClaudeChat: ({ sessionId }: { sessionId: number }) =>
    createElement('div', { 'data-testid': 'chat', 'data-session': sessionId }, createElement('textarea', { 'data-chat-input': '' })),
}));
vi.mock('../Terminal/TerminalPanel', () => ({ TerminalPanel: () => null }));
// The panels have their own tests; here which session and which rail shape (`developContext`) they are given.
vi.mock('../Sidebar/SidebarPanels', () => ({
  SidebarPanels: ({ sessionId, developContext }: { sessionId: number; developContext?: { diff: boolean; pr: boolean } }) =>
    createElement('div', { 'data-testid': 'panels', 'data-session': sessionId, 'data-diff': String(developContext?.diff), 'data-pr': String(developContext?.pr) }),
}));
// The diff pane is its own screen; here what it is given and what source it reads from.
vi.mock('../DiffView/DiffView', () => ({
  DiffView: function DiffViewStub({ sessionId, variant, emptyText, resetKey }: { sessionId: number; variant?: string; emptyText?: string; resetKey?: string }) {
    const source = useDiffSource();
    return createElement('div', {
      tabIndex: -1,
      'data-diff-scroll': '',
      'data-testid': 'diff',
      'data-session': sessionId,
      'data-variant': variant,
      'data-empty': emptyText,
      'data-reset': resetKey,
      'data-readonly': String(source.readOnly),
      'data-snapshot': source.snapshot === null || source.snapshot === undefined ? '' : `${source.snapshot.base}:${source.snapshot.tree}`,
    });
  },
}));
vi.mock('../Search/SearchBar', () => ({ SearchBar: () => createElement('div', { 'data-testid': 'search-bar' }) }));
vi.mock('../Search/SearchContext', () => ({ SearchProvider: ({ children }: { children: React.ReactNode }) => children }));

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

const PR_HEAD = 'p'.repeat(40);
const worktree = (id: number, dir: string, branch: string, branchPr: unknown = null) => ({
  id,
  repo_id: 1,
  kind: { type: 'local_branch', name: branch },
  title: null,
  base_ref: 'origin/main',
  head_sha: 'a'.repeat(40),
  head_unborn: false,
  merge_base_sha: 'b'.repeat(40),
  worktree_path: `/d/serpiff/${dir}`,
  worktree_mode: 'develop',
  develop: true,
  branch_pr: branchPr,
  created_at: '2026-09-01T09:00:00Z',
  updated_at: '2026-09-01T09:00:00Z',
  last_opened_at: '2026-09-01T09:00:00Z',
  remote_head: null,
  review_state: null,
  pr_state: null,
  head_label: null,
  setup: null,
});
const branchPr = (head: string | null = PR_HEAD) => ({ number: 1131, title: 'PR', state: 'open', head_sha: head });

let n = 0;
const answer = (over: Partial<WorktreeChanges> = {}): WorktreeChanges => ({
  range: 'branch',
  base_sha: 'b'.repeat(40),
  tree_sha: String(++n).padStart(40, '0'),
  head_sha: 'h'.repeat(40),
  commits_ahead: 3,
  uncommitted_files: 2,
  files: 5,
  pr_number: null,
  pr_has_more: false,
  ...over,
});

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let sessions: unknown[];
let chats: { session_id: number; chat_id: number; title: string; claude: string | null }[];

beforeEach(() => {
  sessions = [worktree(1, 'fix-login', 'noi/fix-login'), worktree(2, 'i55-callers', 'noi/i55')];
  resetDevelopScreenMemory();
  apiGet.mockReset();
  apiPost.mockReset();
  chats = [{ session_id: 1, chat_id: 11, title: '', claude: 'idle' }];
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/repos') return [REPO];
    if (path === '/api/sessions') return sessions;
    if (path === '/api/develop/status') return chats;
    if (path === '/api/claude/usage') return { windows: [], received_at: null };
    throw new Error(`unexpected GET ${path}`);
  });
  apiPost.mockImplementation(async (path, body) => {
    if (path.endsWith('/worktree-changes')) return answer({ range: (body as { range: 'branch' | 'unpushed' }).range });
    throw new Error(`unexpected POST ${path}`);
  });
  useAppStore.setState({
    appMode: 'develop',
    developSessionId: 1,
    developChatId: null,
    selectedSessionId: null,
    developDiffOpen: false,
    developDiffSaved: null,
    developRanges: {},
    developPanel: null,
    developTerminalOpen: false,
    commitCollapsed: {},
  });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

async function mount(diffKeys?: (id: number) => unknown) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(DevelopScreen, diffKeys ? { diffKeys: diffKeys as never } : {})));
  });
  await settle();
}

const toggle = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Changes"]');
const chat = () => container.querySelector('[data-testid="chat"]');
const diff = () => container.querySelector<HTMLElement>('[data-testid="diff"]');
const band = () => container.querySelector<HTMLElement>('[class*="band"]');
const posts = () => apiPost.mock.calls.filter((c) => String(c[0]).endsWith('/worktree-changes'));
const click = async (el: Element) => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await settle();
};
const segment = (name: string) => [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) => b.textContent === name)!;

describe('the Changes toggle', () => {
  it('sits left of Open in Review (and of Merge), titled Changes, not pressed, with no number before a snapshot', async () => {
    await mount();
    const button = toggle()!;
    expect(button).not.toBeNull();
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(button.title).toBe('Changes');
    expect(button.querySelector('[class*="count"]')).toBeNull();
    const end = container.querySelector('[class*="headerEnd"]')!;
    expect([...end.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))).toEqual(['Changes', 'Open in Review']);
    expect(posts()).toHaveLength(0);
  });

  it('comes before Merge when the worktree has a pull request', async () => {
    sessions = [worktree(1, 'fix-login', 'noi/fix-login', branchPr())];
    await mount();
    const end = container.querySelector('[class*="headerEnd"]')!;
    expect([...end.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))).toEqual(['Changes', 'Merge', 'Open in Review']);
  });

  it('is not there with no worktree chosen', async () => {
    sessions = [];
    await mount();
    expect(toggle()).toBeNull();
  });

  const mountCloneRow = async (post: () => Promise<unknown>) => {
    const clone = { ...REPO, clone_branch: 'main' };
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [clone];
      if (path === '/api/sessions') return [];
      if (path === '/api/develop/status') return [];
      if (path === '/api/claude/usage') return { windows: [], received_at: null };
      throw new Error(`unexpected GET ${path}`);
    });
    apiPost.mockImplementation(post);
    useAppStore.setState({ developSessionId: null });
    await mount();
    expect(toggle()).toBeNull();
    await click(container.querySelector('nav button[title="/r"]')!);
  };

  it('is not there while a default-branch row is being opened', async () => {
    await mountCloneRow(() => new Promise(() => undefined));
    expect(container.textContent).toContain('Opening');
    expect(toggle()).toBeNull();
  });

  it('is not there when opening a default-branch row failed', async () => {
    await mountCloneRow(() => Promise.reject(new ApiError(409, 'no')));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(toggle()).toBeNull();
  });

  it('opens the changes: pressed, the snapshot is taken, the number shows, the diff takes the chat\'s place', async () => {
    await mount();
    expect(diff()).toBeNull();
    await click(toggle()!);
    expect(toggle()!.getAttribute('aria-pressed')).toBe('true');
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toEqual(['/api/sessions/1/worktree-changes', { range: 'branch' }]);
    expect(toggle()!.querySelector('[class*="count"]')!.textContent).toBe('5');
    expect(diff()!.getAttribute('data-variant')).toBe('develop');
    expect(diff()!.getAttribute('data-session')).toBe('1');
    expect(diff()!.getAttribute('data-readonly')).toBe('true');
    expect(diff()!.getAttribute('data-snapshot')).toMatch(/^b{40}:0+\d$/);
  });

  it('swaps back to the chat on the second press, and the chat was never unmounted', async () => {
    await mount();
    const before = chat()!;
    await click(toggle()!);
    // Hidden, not removed: the same element, still in the document (its connection and process stay).
    expect(chat()).toBe(before);
    expect(before.closest('[class*="chatHidden"]')).not.toBeNull();
    await click(toggle()!);
    expect(chat()).toBe(before);
    expect(before.closest('[class*="chatHidden"]')).toBeNull();
    expect(diff()).toBeNull();
    expect(toggle()!.getAttribute('aria-pressed')).toBe('false');
  });

  it('is one switch for every worktree, and not kept across a remount', async () => {
    await mount();
    await click(toggle()!);
    await click(container.querySelector('button[title="/d/serpiff/i55-callers"]')!);
    expect(useAppStore.getState().developDiffOpen).toBe(true);
    expect(diff()!.getAttribute('data-session')).toBe('2');
    expect(posts().map((p) => p[0])).toEqual(['/api/sessions/1/worktree-changes', '/api/sessions/2/worktree-changes']);
    act(() => root.unmount());
    expect(useAppStore.getState().developDiffOpen).toBe(false);
    root = createRoot(container);
  });
});

describe('the band', () => {
  it('has Branch | Unpushed, Unpushed disabled with its reason when there is no pull request, and Branch chosen', async () => {
    await mount();
    await click(toggle()!);
    expect(segment('Branch').getAttribute('aria-checked')).toBe('true');
    expect(segment('Unpushed').disabled).toBe(true);
    expect(segment('Unpushed').title).toBe('No pull request for this branch yet');
  });

  it('defaults to Unpushed when there is a pull request target', async () => {
    sessions = [worktree(1, 'fix-login', 'noi/fix-login', branchPr())];
    await mount();
    await click(toggle()!);
    expect(segment('Unpushed').getAttribute('aria-checked')).toBe('true');
    expect(segment('Unpushed').disabled).toBe(false);
    expect(posts()[0]).toEqual(['/api/sessions/1/worktree-changes', { range: 'unpushed' }]);
  });

  it('a pull request without a head is not a target: Branch', async () => {
    sessions = [worktree(1, 'fix-login', 'noi/fix-login', branchPr(null))];
    await mount();
    await click(toggle()!);
    expect(segment('Branch').getAttribute('aria-checked')).toBe('true');
    expect(segment('Unpushed').disabled).toBe(true);
  });

  it('takes the snapshot again for the other range, and remembers the pick for the worktree', async () => {
    sessions = [worktree(1, 'fix-login', 'noi/fix-login', branchPr()), worktree(2, 'i55-callers', 'noi/i55')];
    await mount();
    await click(toggle()!);
    await click(segment('Branch'));
    expect(posts()[1]).toEqual(['/api/sessions/1/worktree-changes', { range: 'branch' }]);
    expect(useAppStore.getState().developRanges).toEqual({ 1: 'branch' });
    await click(container.querySelector('button[title="/d/serpiff/i55-callers"]')!);
    expect(segment('Branch').getAttribute('aria-checked')).toBe('true');
    await click(container.querySelector('button[title="/d/serpiff/fix-login"]')!);
    expect(segment('Branch').getAttribute('aria-checked')).toBe('true');
  });

  it('goes back to Branch when the pull request goes away, and Unpushed returns with it', async () => {
    sessions = [worktree(1, 'fix-login', 'noi/fix-login', branchPr())];
    await mount();
    await click(toggle()!);
    await click(segment('Unpushed'));
    expect(segment('Unpushed').getAttribute('aria-checked')).toBe('true');
    await act(async () => client.setQueryData(keys.sessions(), [worktree(1, 'fix-login', 'noi/fix-login', null), worktree(2, 'i55-callers', 'noi/i55')]));
    await settle();
    expect(segment('Branch').getAttribute('aria-checked')).toBe('true');
    expect(segment('Unpushed').disabled).toBe(true);
    await act(async () => client.setQueryData(keys.sessions(), [worktree(1, 'fix-login', 'noi/fix-login', branchPr()), worktree(2, 'i55-callers', 'noi/i55')]));
    await settle();
    expect(segment('Unpushed').getAttribute('aria-checked')).toBe('true');
  });

  it('summarises the range: the numbers, the singular, and the base branch or the pull request', async () => {
    await mount();
    await click(toggle()!);
    expect(band()!.textContent).toContain('3 commits and 2 uncommitted files ahead of main');
    apiPost.mockResolvedValue(answer({ commits_ahead: 1, uncommitted_files: 1 }));
    await click(container.querySelector('button[aria-label="Refresh"]')!);
    expect(band()!.textContent).toContain('1 commit and 1 uncommitted file ahead of main');
    apiPost.mockResolvedValue(answer({ commits_ahead: 0, uncommitted_files: 0 }));
    await click(container.querySelector('button[aria-label="Refresh"]')!);
    expect(band()!.textContent).toContain('0 commits and 0 uncommitted files ahead of main');
  });

  it('says ahead of #<number> for Unpushed, and warns when the pull request has commits the worktree does not', async () => {
    sessions = [worktree(1, 'fix-login', 'noi/fix-login', branchPr())];
    apiPost.mockResolvedValue(answer({ range: 'unpushed', pr_number: 1131, pr_has_more: true, commits_ahead: 1, uncommitted_files: 0 }));
    await mount();
    await click(toggle()!);
    expect(band()!.textContent).toContain('1 commit and 0 uncommitted files ahead of #1131');
    expect(band()!.textContent).toContain("The pull request has commits this worktree doesn't have.");
    apiPost.mockResolvedValue(answer({ range: 'unpushed', pr_number: 1131, pr_has_more: false }));
    await click(container.querySelector('button[aria-label="Refresh"]')!);
    expect(band()!.textContent).not.toContain("doesn't have");
  });

  it('Refresh takes the snapshot again', async () => {
    await mount();
    await click(toggle()!);
    expect(posts()).toHaveLength(1);
    await click(container.querySelector('button[aria-label="Refresh"]')!);
    expect(posts()).toHaveLength(2);
    expect(container.querySelector('button[aria-label="Refresh"]')!.getAttribute('title')).toBe('Refresh');
  });
});

describe('a range chosen on the band opens the Files panel (§103)', () => {
  it('opens it when none is open', async () => {
    await mount();
    await click(toggle()!);
    await click(segment('Files'));
    expect(useAppStore.getState().developPanel).toBe('files');
  });

  it('switches to it from another panel (Calls), for Files, Branch and Unpushed alike', async () => {
    sessions = [worktree(1, 'fix-login', 'noi/fix-login', branchPr())];
    useAppStore.setState({ developPanel: 'calls' });
    await mount();
    await click(toggle()!);
    await click(segment('Files'));
    expect(segment('Files').getAttribute('aria-checked')).toBe('true');
    expect(useAppStore.getState().developPanel).toBe('files');
    useAppStore.setState({ developPanel: 'calls' });
    await click(segment('Branch'));
    expect(useAppStore.getState().developPanel).toBe('files');
    useAppStore.setState({ developPanel: 'reviewers' });
    await click(segment('Unpushed'));
    expect(useAppStore.getState().developPanel).toBe('files');
  });

  it('opening the changes with the Changes switch opens it too, in place of another; going back to the chat leaves it', async () => {
    sessions = [worktree(1, 'fix-login', 'noi/fix-login', branchPr())];
    useAppStore.setState({ developPanel: 'reviewers' });
    await mount();
    await click(toggle()!);
    expect(useAppStore.getState().developPanel).toBe('files');
    useAppStore.setState({ developPanel: 'calls' });
    await click(toggle()!);
    expect(useAppStore.getState().developPanel).toBe('calls');
  });

  it('keeps the Files panel open when it already is', async () => {
    useAppStore.setState({ developPanel: 'files' });
    await mount();
    await click(toggle()!);
    await click(segment('Files'));
    expect(useAppStore.getState().developPanel).toBe('files');
  });
});

describe('a branch with no commits (§79)', () => {
  it('says so in one line under the band, and says nothing for a branch with commits', async () => {
    await mount();
    await click(toggle()!);
    expect(band()!.textContent).not.toContain('No commits yet');
    act(() => root.unmount());
    sessions = [{ ...worktree(1, 'fix-login', 'noi/fix-login'), head_unborn: true }];
    apiPost.mockImplementation(async () => answer({ commits_ahead: 0, uncommitted_files: 3 }));
    useAppStore.setState({ developDiffOpen: false });
    root = createRoot(container);
    await mount();
    await click(toggle()!);
    expect(band()!.textContent).toContain('No commits yet');
    expect(diff()).not.toBeNull();
  });
});

describe('the first commit of an unborn session (§79)', () => {
  it('drops the line once the snapshot counts a commit, before the session catches up', async () => {
    sessions = [{ ...worktree(1, 'fix-login', 'noi/fix-login'), head_unborn: true }];
    apiPost.mockImplementation(async () => answer({ commits_ahead: 1 }));
    await mount();
    await click(toggle()!);
    expect(band()!.textContent).not.toContain('No commits yet');
  });
});

describe('an unborn session whose snapshot failed (§79)', () => {
  it('does not say "No commits yet" over the error', async () => {
    sessions = [{ ...worktree(1, 'fix-login', 'noi/fix-login'), head_unborn: true }];
    apiPost.mockRejectedValue(new ApiError(500, 'git failed'));
    await mount();
    await click(toggle()!);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(band()!.textContent).not.toContain('No commits yet');
  });
});

describe('what the diff area shows', () => {
  it('passes "No changes." for an empty Branch and "Everything is pushed." for an empty Unpushed', async () => {
    await mount();
    await click(toggle()!);
    expect(diff()!.getAttribute('data-empty')).toBe('No changes.');
    sessions = [worktree(1, 'fix-login', 'noi/fix-login', branchPr())];
    await act(async () => client.setQueryData(keys.sessions(), sessions));
    await settle();
    expect(segment('Unpushed').getAttribute('aria-checked')).toBe('true');
    expect(diff()!.getAttribute('data-empty')).toBe('Everything is pushed.');
  });

  it('says why a snapshot failed in the middle with Retry, and Retry takes it again', async () => {
    apiPost.mockRejectedValueOnce(new ApiError(409, 'gone', undefined, undefined, undefined, undefined, 'worktree_missing'));
    await mount();
    await click(toggle()!);
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('The worktree was not found.');
    expect(diff()).toBeNull();
    const retry = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Retry')!;
    await click(retry);
    expect(posts()).toHaveLength(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(diff()).not.toBeNull();
  });

  it('words the other failures', async () => {
    for (const [code, text] of [
      ['pr_head_missing', "The pull request's head is not in this clone. Fetch it and refresh."],
      ['unborn_head', 'This branch has no commits yet.'],
    ] as const) {
      useAppStore.setState({ developDiffOpen: false });
      apiPost.mockReset();
      apiPost.mockRejectedValue(new ApiError(409, 'x', undefined, undefined, undefined, undefined, code));
      act(() => root.unmount());
      root = createRoot(container);
      await mount();
      await click(toggle()!);
      expect(container.querySelector('[role="alert"]')!.textContent).toBe(text);
    }
  });

  it('mounts the diff\'s keys only while the diff is up', async () => {
    const keysEl = (id: number) => createElement('i', { 'data-testid': 'keys', 'data-session': id });
    await mount(keysEl);
    expect(container.querySelector('[data-testid="keys"]')).toBeNull();
    await click(toggle()!);
    expect(container.querySelector('[data-testid="keys"]')!.getAttribute('data-session')).toBe('1');
    await click(toggle()!);
    expect(container.querySelector('[data-testid="keys"]')).toBeNull();
  });
});

describe('the right rail', () => {
  it('is there with no pull request only while the changes show, for Files, Calls and Usages', async () => {
    await mount();
    expect(container.querySelector('[data-testid="panels"]')).toBeNull();
    await click(toggle()!);
    const panels = container.querySelector('[data-testid="panels"]')!;
    expect(panels.getAttribute('data-session')).toBe('1');
    expect(panels.getAttribute('data-diff')).toBe('true');
    expect(panels.getAttribute('data-pr')).toBe('false');
    await click(toggle()!);
    expect(container.querySelector('[data-testid="panels"]')).toBeNull();
  });

  it('with a pull request: the PR panels while the chat shows, all of them while the changes do', async () => {
    sessions = [worktree(1, 'fix-login', 'noi/fix-login', branchPr())];
    await mount();
    expect(container.querySelector('[data-testid="panels"]')!.getAttribute('data-diff')).toBe('false');
    expect(container.querySelector('[data-testid="panels"]')!.getAttribute('data-pr')).toBe('true');
    await click(toggle()!);
    expect(container.querySelector('[data-testid="panels"]')!.getAttribute('data-diff')).toBe('true');
    expect(container.querySelector('[data-testid="panels"]')!.getAttribute('data-pr')).toBe('true');
  });

  it('keeps the saved panel while the chat shows, and draws the rail closed then', async () => {
    sessions = [worktree(1, 'fix-login', 'noi/fix-login', branchPr())];
    useAppStore.setState({ developPanel: 'files' });
    await mount();
    // Files is hidden while the chat shows: the shell is drawn closed (hidden, not unmounted), and the saved value stays.
    const shell = () => container.querySelector('[data-testid="panels"]')!.closest('[class*="sidebarPair"]')!;
    expect(shell().className).toContain('hidden');
    expect(useAppStore.getState().developPanel).toBe('files');
    await click(toggle()!);
    expect(shell().className).not.toContain('hidden');
    expect(useAppStore.getState().developPanel).toBe('files');
    await click(toggle()!);
    expect(useAppStore.getState().developPanel).toBe('files');
  });
});

describe('taking the snapshot again', () => {
  const setChats = async (claude: string) => {
    chats = [{ session_id: 1, chat_id: 11, title: '', claude }];
    await act(async () => client.setQueryData(keys.developStatus(), chats));
    await settle();
  };

  it('not while Claude answers, with a notice on the band; the end of the answer takes it', async () => {
    chats = [{ session_id: 1, chat_id: 11, title: '', claude: 'busy' }];
    await mount();
    await click(toggle()!);
    expect(posts()).toHaveLength(1);
    expect(band()!.textContent).toContain('Claude is still working — the diff may be out of date.');
    await setChats('busy');
    expect(posts()).toHaveLength(1);
    await setChats('idle');
    expect(posts()).toHaveLength(2);
    expect(band()!.textContent).not.toContain('Claude is still working');
  });

  it('a busy chat of another worktree does not count', async () => {
    chats = [{ session_id: 2, chat_id: 21, title: '', claude: 'busy' }];
    await mount();
    await click(toggle()!);
    expect(band()!.textContent).not.toContain('Claude is still working');
  });

  it('Refresh works while Claude answers', async () => {
    chats = [{ session_id: 1, chat_id: 11, title: '', claude: 'busy' }];
    await mount();
    await click(toggle()!);
    await click(container.querySelector('button[aria-label="Refresh"]')!);
    expect(posts()).toHaveLength(2);
  });

  it('a moved pull request head takes it even while Claude answers', async () => {
    chats = [{ session_id: 1, chat_id: 11, title: '', claude: 'busy' }];
    sessions = [worktree(1, 'fix-login', 'noi/fix-login', branchPr())];
    await mount();
    await click(toggle()!);
    expect(posts()).toHaveLength(1);
    await act(async () => client.setQueryData(keys.sessions(), [worktree(1, 'fix-login', 'noi/fix-login', branchPr('q'.repeat(40)))]));
    await settle();
    expect(posts()).toHaveLength(2);
  });

  it('a snapshot that comes out the same pair keeps the diff\'s source as it was', async () => {
    const same = answer();
    apiPost.mockResolvedValue(same);
    await mount();
    await click(toggle()!);
    const before = diff()!.getAttribute('data-snapshot');
    await click(container.querySelector('button[aria-label="Refresh"]')!);
    expect(posts()).toHaveLength(2);
    expect(diff()!.getAttribute('data-snapshot')).toBe(before);
  });

  it('chat -> changes takes it again each time', async () => {
    await mount();
    await click(toggle()!);
    await click(toggle()!);
    await click(toggle()!);
    expect(posts()).toHaveLength(2);
  });
});

describe('the store while the changes show', () => {
  it('parks Review\'s file-keyed state on the way in and puts it back on the way out', async () => {
    useAppStore.setState({ selectedSessionId: 3, selection: { path: 'a.ts', decl: null, scroll: true, unfold: false, anchor: null, flash: true, nonce: 1 } });
    await mount();
    await click(toggle()!);
    expect(useAppStore.getState().selection.path).toBeNull();
    useAppStore.getState().selectPath('changed.ts');
    await click(toggle()!);
    expect(useAppStore.getState().selection.path).toBe('a.ts');
  });

  it('throws the changes\' own state away when another worktree is chosen', async () => {
    useAppStore.setState({ selectedSessionId: 3 });
    await mount();
    await click(toggle()!);
    useAppStore.getState().selectPath('changed.ts');
    expect(useAppStore.getState().selection.path).toBe('changed.ts');
    await click(container.querySelector('button[title="/d/serpiff/i55-callers"]')!);
    expect(useAppStore.getState().selection.path).toBeNull();
  });

  it('parks Review\'s full-file pane and search on the way in and puts them back on the way out', async () => {
    useAppStore.setState({ selectedSessionId: 3, searchOpen: true, searchQuery: 'foo' });
    act(() => useAppStore.getState().openFullFile({ path: 'a.ts', line: 1, side: 'right', scope: null } as never));
    await mount();
    const parked = useAppStore.getState().fullFile;
    expect(parked).not.toBeNull();
    await click(toggle()!);
    expect(useAppStore.getState().fullFile).toBeNull();
    expect(useAppStore.getState().searchOpen).toBe(false);
    // The changes' own pane stays open (it is not closed behind the reader's back).
    act(() => useAppStore.getState().openFullFile({ path: 'c.ts', line: 1, side: 'right', scope: null } as never));
    await settle();
    expect(useAppStore.getState().fullFile).not.toBeNull();
    await click(toggle()!);
    expect(useAppStore.getState().fullFile).toBe(parked);
    expect(useAppStore.getState().searchQuery).toBe('foo');
  });

  it('gives the focus to the changes when they open over a focused chat input, and back to it when they close', async () => {
    await mount();
    const input = container.querySelector<HTMLElement>('[data-chat-input]')!;
    input.focus();
    expect(document.activeElement).toBe(input);
    await click(toggle()!);
    // The pane that scrolls (so Space and the arrows move the diff), once it is there.
    expect(document.activeElement).toBe(container.querySelector('[data-diff-scroll]'));
    await click(toggle()!);
    expect(document.activeElement).toBe(input);
  });

  it('a no_pull_request answer goes back to Branch without rewriting the pick, shows no error, and Unpushed returns when the pull request moves', async () => {
    sessions = [worktree(1, 'fix-login', 'noi/fix-login', branchPr())];
    useAppStore.setState({ developRanges: { 1: 'unpushed' } });
    apiPost.mockImplementation(async (_path, body) => {
      if ((body as { range: string }).range === 'unpushed') throw new ApiError(409, 'none', undefined, undefined, undefined, undefined, 'no_pull_request');
      return answer();
    });
    await mount();
    await click(toggle()!);
    expect(segment('Branch').getAttribute('aria-checked')).toBe('true');
    expect(segment('Unpushed').disabled).toBe(true);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(useAppStore.getState().developRanges).toEqual({ 1: 'unpushed' });
    apiPost.mockImplementation(async (_path, body) => answer({ range: (body as { range: 'branch' | 'unpushed' }).range }));
    await act(async () => client.setQueryData(keys.sessions(), [worktree(1, 'fix-login', 'noi/fix-login', branchPr('q'.repeat(40)))]));
    await settle();
    expect(segment('Unpushed').disabled).toBe(false);
    expect(segment('Unpushed').getAttribute('aria-checked')).toBe('true');
  });
});
