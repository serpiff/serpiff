// @vitest-environment happy-dom
//
// The stacked PR chip of the Develop header (Issue #1336, docs/design.md §74): right of the PR badge for the row whose PR the
// routes can work on, and its rows (open the PR's branch worktree, the New worktree dialog on the PR, disabled with the
// reason for a closed PR with no worktree, the current one inert).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PrStackEntry, StackInfo } from '../../api/types';
import { resetDevelopScreenMemory } from '../../lib/developScreenMemory';
import { useAppStore } from '../../store';
import { DevelopScreen } from './DevelopScreen';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const getStack = vi.fn<(id: number) => Promise<StackInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
  getStack: (id: number) => getStack(id),
}));
vi.mock('../ClaudeChat/ClaudeChat', () => ({
  ClaudeChat: ({ sessionId }: { sessionId: number }) =>
    createElement('div', { key: sessionId, 'data-testid': 'chat', 'data-session': sessionId }, createElement('textarea', { 'data-chat-input': '' })),
}));
vi.mock('../Terminal/TerminalPanel', () => ({ TerminalPanel: () => null }));
vi.mock('../Sidebar/SidebarPanels', () => ({ SidebarPanels: () => null }));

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
const HEAD = 'c'.repeat(40);
const worktree = (id: number, dir: string, branch: string, over: object = {}) => ({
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
  ...over,
});
const pr = (number: number, head_sha: string | null = HEAD) => ({ number, title: `PR ${number}`, state: 'open', head_sha });
const entry = (position: number, state: PrStackEntry['state']): PrStackEntry => ({ position, number: 10 + position, title: `title ${position}`, state, head_ref: `noi/i${position}` });
// #11 merged (its worktree is gone), #12 this one, #13 open with a worktree (session 4), #14 draft with none, #15 closed with none.
const STACK: StackInfo = {
  stack: {
    number: 9,
    url: 'https://github.com/noi/serpiff/stack/9',
    position: 2,
    size: 5,
    base_ref: 'main',
    total: 5,
    entries: [entry(1, 'merged'), entry(2, 'open'), entry(3, 'open'), entry(4, 'draft'), entry(5, 'closed')],
  },
  poll_interval_secs: 0,
};

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
let sessions: unknown[];

beforeEach(() => {
  sessions = [worktree(2, 'i2', 'noi/i2', { branch_pr: pr(12) }), worktree(4, 'i3', 'noi/i3', { branch_pr: pr(13) })];
  resetDevelopScreenMemory();
  apiGet.mockReset().mockImplementation(async (path) => {
    if (path === '/api/repos') return [REPO];
    if (path === '/api/sessions') return sessions;
    if (path === '/api/develop/status') return [];
    if (path === '/api/claude/usage') return { windows: [], received_at: null };
    throw new Error(`unexpected GET ${path}`);
  });
  apiPost.mockReset().mockResolvedValue(undefined);
  getStack.mockReset().mockResolvedValue(STACK);
  useAppStore.setState({ appMode: 'develop', developSessionId: 2, developChatId: null, selectedSessionId: null, developPrRequest: null, toasts: [] });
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
  // The header of the shown row is drawn (the sessions are read): what is or is not there after this is then up to the test.
  await vi.waitFor(() => expect(container.querySelector('[class*="headerName"]')).not.toBeNull());
}
/** For a test that expects the chip: it waits (with a limit) until the stack is read and the chip drawn. */
async function mountWithChip() {
  await mount();
  await vi.waitFor(() => expect(chip()).not.toBeNull());
}
/** Lets what the last answer started finish (its renders), after the test has seen that the read was made. */
const flush = () => act(async () => {});
const chip = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Stack:"]');
const rows = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="stack-row"]')];
const click = (el: Element) =>
  act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });

describe('the stack chip in the Develop header', () => {
  it('is right of the PR badge, named by its place, and read for the shown session once', async () => {
    await mountWithChip();
    expect(chip()!.getAttribute('aria-label')).toBe('Stack: 2 of 5');
    expect(chip()!.previousElementSibling?.getAttribute('data-state')).toBe('open');
    expect(getStack).toHaveBeenCalledTimes(1);
    expect(getStack).toHaveBeenCalledWith(2);
  });

  it('is not there when the PR is in no stack', async () => {
    getStack.mockResolvedValue({ stack: null, poll_interval_secs: 0 });
    await mount();
    await vi.waitFor(() => expect(getStack).toHaveBeenCalledWith(2));
    await flush();
    expect(chip()).toBeNull();
  });

  it('is not there with no PR target (no head recorded yet), and nothing is read', async () => {
    sessions = [worktree(2, 'i2', 'noi/i2', { branch_pr: pr(12, null) })];
    await mount();
    expect(chip()).toBeNull();
    expect(getStack).not.toHaveBeenCalled();
  });

  it('is not there for a worktree with no pull request, and nothing is read', async () => {
    sessions = [worktree(5, 'none', 'noi/none')];
    useAppStore.setState({ developSessionId: 5 });
    await mount();
    expect(chip()).toBeNull();
    expect(getStack).not.toHaveBeenCalled();
  });

  it('does not show another pull request’s stack while the answer of the cache is not of the session’s PR', async () => {
    await mountWithChip();
    // The branch's PR was replaced by #99: the cached stack (read for #12) is not shown meanwhile.
    getStack.mockImplementation(() => new Promise(() => {}));
    sessions = [worktree(2, 'i2', 'noi/i2', { branch_pr: pr(99) }), worktree(4, 'i3', 'noi/i3', { branch_pr: pr(13) })];
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['sessions'] });
    });
    await vi.waitFor(() => expect(chip()).toBeNull());
  });

  it('shows for a PR session moved to Develop too (its row shows the PR badge)', async () => {
    sessions = [
      worktree(6, 'pr12', 'x', { kind: { type: 'pull_request', number: 12 }, title: 'PR 12', pr_state: 'open', pr_draft: false, head_label: 'noi/i2', head_sha: HEAD }),
    ];
    useAppStore.setState({ developSessionId: 6 });
    await mountWithChip();
    expect(getStack).toHaveBeenCalledWith(6);
  });
});

describe('the stack popover in Develop', () => {
  it('closes when the settings open (the , key) while it stays open', async () => {
    await mountWithChip();
    await click(chip()!);
    expect(document.querySelector('[role="dialog"][aria-label="Stack #9"]')).not.toBeNull();
    await act(async () => useAppStore.getState().setSettingsOpen(true));
    expect(document.querySelector('[role="dialog"][aria-label="Stack #9"]')).toBeNull();
    await act(async () => useAppStore.getState().setSettingsOpen(false));
  });

  it('lists the rows with their words: the current one, open, create, and the closed ones with no worktree disabled', async () => {
    await mountWithChip();
    await click(chip()!);
    expect(rows().map((r) => r.getAttribute('data-action'))).toEqual(['disabled', 'create', 'open', 'current', 'disabled']);
    const disabled = rows()[0];
    expect(disabled.title).toContain('This pull request is closed or merged, so a Develop worktree can');
    expect(rows()[1].textContent).toContain('Create');
  });

  it('opens the Develop session of the PR’s branch and closes the popover', async () => {
    await mountWithChip();
    await click(chip()!);
    await click(rows()[2]);
    const s = useAppStore.getState();
    expect([s.appMode, s.developSessionId]).toEqual(['develop', 4]);
    expect(document.querySelector('[role="dialog"][aria-label="Stack #9"]')).toBeNull();
    expect(apiPost.mock.calls.some(([path]) => path === '/api/sessions')).toBe(false);
  });

  it('drops a worktree being made as the chosen row when it opens another (openSessionInDevelop clears it)', async () => {
    useAppStore.setState({ developCreating: { key: 'x', name: 'x', repoId: 1, failed: false } as never });
    await mountWithChip();
    await click(chip()!);
    await click(rows()[2]);
    expect(useAppStore.getState().developCreating).toBeNull();
  });

  it('asks the New worktree dialog for an open or draft PR with none (the base is §59’s)', async () => {
    await mountWithChip();
    await click(chip()!);
    await click(rows()[1]);
    expect(useAppStore.getState().developPrRequest).toMatchObject({ repoId: 1, prNumber: 14 });
    expect(document.querySelector('[role="dialog"][aria-label="Stack #9"]')).toBeNull();
    // The New worktree dialog is up, on the PR.
    await vi.waitFor(() => expect((document.getElementById('nwd-branch') as HTMLInputElement | null)?.value).toBe('#14'));
  });

  it('does nothing for the current row and for a disabled one', async () => {
    await mountWithChip();
    await click(chip()!);
    await click(rows()[3]);
    await click(rows()[0]);
    expect(useAppStore.getState().developSessionId).toBe(2);
    expect(useAppStore.getState().developPrRequest).toBeNull();
    expect(rows()).toHaveLength(5);
  });

  it('puts the focus on the chat input when the move takes the chip away (no seed: the stack of the new session is not read yet)', async () => {
    // The answer is not consistent (its position is not among the entries: a long stack), so there is no seed.
    const long: StackInfo = { ...STACK, stack: { ...STACK.stack!, entries: STACK.stack!.entries.filter((e) => e.position !== 2) } };
    getStack.mockImplementation((id) => (id === 2 ? Promise.resolve(long) : new Promise(() => {})));
    await mountWithChip();
    await click(chip()!);
    await click(rows()[2]);
    expect(useAppStore.getState().developSessionId).toBe(4);
    await vi.waitFor(() => expect(chip()).toBeNull());
    await vi.waitFor(() => expect(document.activeElement?.hasAttribute('data-chat-input')).toBe(true));
  });
});

describe('the stack chip after an open in Develop (seed and first read)', () => {
  const at3: StackInfo = { ...STACK, stack: { ...STACK.stack!, position: 3 } };
  /** The read of session 4 is held until `answer` or `fail` is called. */
  function holdSession4() {
    const held: { answer: (v: StackInfo) => void; fail: (e: unknown) => void } = { answer: () => {}, fail: () => {} };
    getStack.mockImplementation((id) => (id === 4 ? new Promise((resolve, reject) => ((held.answer = resolve), (held.fail = reject))) : Promise.resolve(STACK)));
    return held;
  }
  const spinner = () => chip()?.querySelector('[class*="spin"]') ?? null;
  /** Opens session 4 from the popover and waits until its first read is on its way (the chip is the seed). */
  async function openSession4() {
    await mountWithChip();
    await click(chip()!);
    await click(rows()[2]);
    await vi.waitFor(() => expect(getStack).toHaveBeenCalledWith(4));
    expect(useAppStore.getState().developSessionId).toBe(4);
  }

  it('keeps the chip at once (position of the opened one), spins until the first read is back, then stops', async () => {
    const held = holdSession4();
    await openSession4();
    expect(chip()!.getAttribute('aria-label')).toBe('Stack: 3 of 5 (Switching…)');
    expect(chip()!.textContent).toBe(' 3/5');
    expect(spinner()).not.toBeNull();
    expect(chip()!.getAttribute('aria-busy')).toBe('true');
    await act(async () => held.answer(at3));
    await vi.waitFor(() => expect(spinner()).toBeNull());
    expect(chip()!.getAttribute('aria-label')).toBe('Stack: 3 of 5');
    expect(chip()!.textContent).toBe('≣ 3/5');
    expect(chip()!.getAttribute('aria-busy')).toBeNull();
  });

  it('does not spin again for a refresh after that', async () => {
    const held = holdSession4();
    await openSession4();
    await act(async () => held.answer(at3));
    await vi.waitFor(() => expect(spinner()).toBeNull());
    const reads = getStack.mock.calls.filter(([id]) => id === 4).length;
    getStack.mockImplementation(() => new Promise(() => {})); // the refresh is on its way, not answered
    await act(async () => {
      void client.invalidateQueries({ queryKey: ['session', 4, 'stack'] });
    });
    await vi.waitFor(() => expect(getStack.mock.calls.filter(([id]) => id === 4).length).toBe(reads + 1));
    expect(spinner()).toBeNull();
    expect(chip()).not.toBeNull();
  });

  it('stops spinning when the first read fails, and keeps the seed through an invalidation', async () => {
    const held = holdSession4();
    await openSession4();
    await act(async () => held.fail(new Error('offline')));
    await vi.waitFor(() => expect(spinner()).toBeNull());
    expect(chip()!.getAttribute('aria-label')).toBe('Stack: 3 of 5');
    const reads = getStack.mock.calls.filter(([id]) => id === 4).length;
    getStack.mockImplementation(() => new Promise(() => {}));
    await act(async () => {
      void client.invalidateQueries({ queryKey: ['session', 4, 'stack'] });
    });
    await vi.waitFor(() => expect(getStack.mock.calls.filter(([id]) => id === 4)).toHaveLength(reads + 1));
    expect(chip()).not.toBeNull();
    expect(client.getQueryData<StackInfo>(['session', 4, 'stack'])!.stack!.position).toBe(3);
  });

  it('starts the poll from the seed’s interval, also after the first read failed', async () => {
    const polled: StackInfo = { ...STACK, poll_interval_secs: 1 };
    let reads4 = 0;
    getStack.mockImplementation((id) => (id === 4 ? (++reads4 === 1 ? Promise.reject(new Error('offline')) : new Promise(() => {})) : Promise.resolve(polled)));
    await openSession4();
    expect(client.getQueryData<StackInfo>(['session', 4, 'stack'])!.poll_interval_secs).toBe(1);
    // A second read of session 4 that nobody asked for: the poll.
    await vi.waitFor(() => expect(reads4).toBeGreaterThanOrEqual(2), { timeout: 4000 });
  });

  it('puts no seed when the session has its own answer in the cache, and spins until its first read', async () => {
    const held = holdSession4();
    client.setQueryData(['session', 4, 'stack'], { ...STACK, stack: { ...STACK.stack!, position: 3, size: 6 } });
    await openSession4();
    expect(chip()!.getAttribute('aria-label')).toBe('Stack: 3 of 6 (Switching…)');
    await act(async () => held.answer(at3));
    await vi.waitFor(() => expect(spinner()).toBeNull());
    expect(chip()!.getAttribute('aria-label')).toBe('Stack: 3 of 5');
  });

  it('shows no spinner when another session is shown than the one opened, and none when it comes back later', async () => {
    const held = holdSession4();
    await openSession4();
    expect(spinner()).not.toBeNull();
    await act(async () => useAppStore.setState({ developSessionId: 2 }));
    await vi.waitFor(() => expect(chip()!.getAttribute('aria-label')).toBe('Stack: 2 of 5'));
    expect(spinner()).toBeNull();
    await act(async () => useAppStore.setState({ developSessionId: 4 }));
    await act(async () => held.answer(at3));
    await vi.waitFor(() => expect(chip()!.getAttribute('aria-label')).toBe('Stack: 3 of 5'));
    expect(spinner()).toBeNull();
  });
});
