// @vitest-environment happy-dom
//
// The stacked PR chip of the Review header (Issue #1336, docs/design.md §74, §7): beside the session switcher for a session
// whose PR is in a stack; the last thing to move into the "…" menu, whose row opens the same popover; its rows open the PR's
// Review session or make it (no confirmation: a 409 opens the existing one, a failure is a toast, a changed mode stays).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COMMITS_BRANCHES, EMPTY_SEARCH, EMPTY_SEARCH_NAV, FILES, OTHER_REPO, REPO, SESSIONS_QUIET, SESSION_INFO, SETTINGS } from '../../../.storybook/fixtures';
import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { PrStackEntry, SessionRecord, StackInfo } from '../../api/types';
import { DiffSourceContext } from '../../lib/diffSource';
import { OPEN_MODE_READ_MS } from '../../lib/sessionMode';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { HeaderBar } from './HeaderBar';
import { forceHeaderOverflow } from './headerOverflowTestKit';

const apiGet = vi.hoisted(() => vi.fn<(path: string) => Promise<unknown>>());
const apiPost = vi.hoisted(() => vi.fn<(path: string, body?: unknown) => Promise<unknown>>());
const getStack = vi.hoisted(() => vi.fn<(id: number) => Promise<StackInfo>>());
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
  getStack: (id: number) => getStack(id),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION_ID = SESSION_INFO.id; // PR 412 of repository 1
const entry = (position: number, number: number, state: PrStackEntry['state']): PrStackEntry => ({ position, number, title: `title ${position}`, state, head_ref: `b${position}` });
const STACK: StackInfo = {
  stack: {
    number: 9,
    url: 'https://github.com/noi/serpiff/stack/9',
    position: 2,
    size: 3,
    base_ref: 'main',
    total: 3,
    entries: [entry(1, 9001, 'merged'), entry(2, 412, 'open'), entry(3, 9003, 'draft')],
  },
  poll_interval_secs: 0,
};
const prSession = (id: number, number: number) => ({ ...SESSIONS_QUIET[0], id, repo_id: 1, kind: { type: 'pull_request', number }, develop: false }) as SessionRecord;
const created = (id: number, number: number) => prSession(id, number);
const BRANCH = {
  ...SESSION_INFO,
  kind: { type: 'local_branch', name: 'noi/fix-login' },
  head_label: null,
  pr_state: null,
  branch_pr: { number: 412, title: 'x', state: 'open', head_sha: 'c'.repeat(40) },
} as typeof SESSION_INFO;

let sessionsReply: SessionRecord[];
let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function bar(sessionId: number, info: typeof SESSION_INFO) {
  return createElement(HeaderBar, {
    sessionId,
    info,
    scrollElRef: { current: null },
    totalCount: FILES.length,
    viewedCount: 0,
    commentCount: 0,
    refreshAttention: false,
    githubSyncAttention: false,
    newCommitsAttention: false,
    connectionAttention: false,
    onRefresh: vi.fn(),
    refreshPending: false,
  });
}
async function render(sessionId: number, info: typeof SESSION_INFO) {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchResultsContext.Provider,
          { value: EMPTY_SEARCH },
          createElement(
            SearchCurrentNavContext.Provider,
            { value: EMPTY_SEARCH_NAV },
            createElement(DiffSourceContext.Provider, { value: { readOnly: false, commit: null, snapshot: null } }, bar(sessionId, info)),
          ),
        ),
      ),
    );
  });
  await vi.waitFor(() => expect(container.querySelector('[data-header-text-watch]')).not.toBeNull());
}
/** Mounts the bar and, unless `expectChip` is false, waits (with a limit) until the stack is read and the chip drawn. */
async function mount(info: typeof SESSION_INFO = SESSION_INFO, expectChip = true) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.repos(), [REPO, OTHER_REPO]);
  qc.setQueryData(keys.sessions(), sessionsReply);
  qc.setQueryData(keys.files(SESSION_ID), FILES);
  qc.setQueryData(keys.commits(SESSION_ID), COMMITS_BRANCHES);
  qc.setQueryData(keys.settings(), SETTINGS);
  // The merged PR's session is read already (an open then goes at once); the tests of the read take it out.
  qc.setQueryData(keys.session(301), { ...SESSION_INFO, id: 301 });
  await render(info.id, info);
  if (expectChip) await vi.waitFor(() => expect(chip()).not.toBeNull());
}
const chip = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Stack:"]');
const popover = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Stack #9"]');
const rows = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="stack-row"]')];
const toasts = () => useAppStore.getState().toasts.map((x) => x.text);
const click = (el: Element) =>
  act(async () => {
    (el as HTMLElement).click();
  });
const pressEscape = () => act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
const creates = () => apiPost.mock.calls.filter(([path]) => path === '/api/sessions');

beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  sessionsReply = [...SESSIONS_QUIET, prSession(301, 9001)];
  apiGet.mockReset().mockImplementation(async (path) => {
    if (path === '/api/repos') return [REPO, OTHER_REPO];
    if (path === '/api/sessions') return sessionsReply;
    return new Promise(() => {});
  });
  apiPost.mockReset().mockResolvedValue(undefined);
  getStack.mockReset().mockResolvedValue(STACK);
  useAppStore.setState({ selectedSessionId: SESSION_ID, appMode: 'review', developSessionId: null, toasts: [], stackMove: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

describe('the stack chip in the Review header', () => {
  it('is right of the session switcher, named by its place, and read once for the session', async () => {
    await mount();
    expect(chip()!.getAttribute('aria-label')).toBe('Stack: 2 of 3');
    expect(chip()!.textContent).toBe('≣ 2/3');
    // Right after the session switcher (its trigger carries the text-watch mark).
    const wrapper = chip()!.parentElement!;
    const before = wrapper.previousElementSibling!;
    expect(before.hasAttribute('data-header-text-watch') || before.querySelector('[data-header-text-watch]') !== null).toBe(true);
    expect(getStack).toHaveBeenCalledTimes(1);
    expect(getStack).toHaveBeenCalledWith(SESSION_ID);
  });

  it('is not there when the PR is in no stack', async () => {
    getStack.mockResolvedValue({ stack: null, poll_interval_secs: 0 });
    await mount(SESSION_INFO, false);
    await vi.waitFor(() => expect(getStack).toHaveBeenCalledWith(SESSION_ID));
    await act(async () => {});
    expect(chip()).toBeNull();
  });

  it('is not there, and nothing is read, for a branch session with no PR or no head recorded', async () => {
    await mount({ ...BRANCH, branch_pr: null } as typeof SESSION_INFO, false);
    expect(chip()).toBeNull();
    await render(SESSION_ID, { ...BRANCH, branch_pr: { ...BRANCH.branch_pr!, head_sha: null } } as typeof SESSION_INFO);
    expect(chip()).toBeNull();
    expect(getStack).not.toHaveBeenCalled();
  });

  it('is there for a branch session whose PR the routes can work on', async () => {
    await mount(BRANCH);
    expect(chip()).not.toBeNull();
    expect(getStack).toHaveBeenCalledWith(SESSION_ID);
  });

  it('comes after the first read and goes when the PR target does', async () => {
    let answer: (v: StackInfo) => void = () => {};
    getStack.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await mount(SESSION_INFO, false);
    await vi.waitFor(() => expect(getStack).toHaveBeenCalledWith(SESSION_ID));
    expect(chip()).toBeNull();
    await act(async () => answer(STACK));
    await vi.waitFor(() => expect(chip()).not.toBeNull());
    await render(SESSION_ID, { ...BRANCH, branch_pr: null } as typeof SESSION_INFO);
    expect(chip()).toBeNull();
  });
});

describe('the stack popover in Review', () => {
  it('opens on the chip, lists the rows (open for a PR with a session, create for one without, current inert)', async () => {
    await mount();
    await click(chip()!);
    expect(popover()).not.toBeNull();
    expect(rows().map((r) => r.getAttribute('data-action'))).toEqual(['create', 'current', 'open']);
    expect(chip()!.getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps the row with no session pressable over a remote connection: it makes a PR session, which is served there (§93, §94)', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    await mount();
    await click(chip()!);
    expect(rows().map((r) => r.getAttribute('data-action'))).toEqual(['create', 'current', 'open']);
    expect(rows()[0].getAttribute('aria-disabled')).toBeNull();
  });

  it('opens the PR’s session when the list has it (a merged one too) and closes', async () => {
    await mount();
    await click(chip()!);
    await click(rows()[2]);
    const s = useAppStore.getState();
    expect([s.appMode, s.selectedSessionId]).toEqual(['review', 301]);
    expect(popover()).toBeNull();
    expect(creates()).toHaveLength(0);
    // The stack answer of this session is the cache of the one opened, at its position, and the chip stays.
    expect(qc.getQueryData<StackInfo>(keys.stack(301))!.stack!.position).toBe(1);
  });

  it('makes the session without asking when there is none, keeps the popover open with a spinner on the row, and moves when it is made', async () => {
    let finish: (v: unknown) => void = () => {};
    apiPost.mockImplementation((path) => (path === '/api/sessions' ? new Promise((resolve) => (finish = resolve)) : Promise.resolve(undefined)));
    await mount();
    await click(chip()!);
    await click(rows()[0]);
    expect(creates()).toEqual([['/api/sessions', { repo_id: 1, kind: { type: 'pull_request', number: 9003 } }]]);
    // Still open: the pressed row has the spinner, aria-busy and the title; the others only wait, and say nothing.
    expect(popover()).not.toBeNull();
    expect(rows()[0].getAttribute('aria-busy')).toBe('true');
    expect(rows()[0].querySelector('[class*="spin"]')).not.toBeNull();
    expect(rows()[0].title).toBe('title 3\nCreating a session…');
    expect(rows()[0].textContent).not.toContain('Create');
    // The name of the row says what it does (text hidden from the eye).
    expect(rows()[0].textContent).toContain('Creating a session…');
    expect(rows()[2].getAttribute('aria-disabled')).toBe('true');
    expect(rows()[2].getAttribute('aria-busy')).toBeNull();
    expect(rows()[2].title).toBe('title 1');
    expect(rows()[2].querySelector('[class*="spin"]')).toBeNull();
    // The pressed row keeps the focus ability (aria-disabled, not disabled), and pressing the others does nothing.
    expect(rows()[0].disabled).toBe(false);
    await click(rows()[2]);
    await click(rows()[0]);
    expect(creates()).toHaveLength(1);
    expect(useAppStore.getState().selectedSessionId).toBe(SESSION_ID);
    await act(async () => finish(created(302, 9003)));
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBe(302));
    expect(useAppStore.getState().selectedSessionId).toBe(302);
    expect(popover()).toBeNull();
    expect(useAppStore.getState().stackMove).toBeNull();
    // The new session's chip starts from this answer, at the made session's position.
    expect(qc.getQueryData<StackInfo>(keys.stack(302))!.stack!.position).toBe(3);
  });

  it('shows the creation on the chip when the popover is closed meanwhile (Escape), and on the row when it is opened again', async () => {
    let finish: (v: unknown) => void = () => {};
    apiPost.mockImplementation((path) => (path === '/api/sessions' ? new Promise((resolve) => (finish = resolve)) : Promise.resolve(undefined)));
    await mount();
    expect(chip()!.getAttribute('aria-busy')).toBeNull();
    await click(chip()!);
    await click(rows()[0]);
    // The popover is open: it says it, the chip does not need to.
    expect(chip()!.getAttribute('aria-busy')).toBeNull();
    await pressEscape();
    expect(popover()).toBeNull();
    expect(chip()!.getAttribute('aria-busy')).toBe('true');
    expect(chip()!.getAttribute('aria-label')).toBe('Stack: 2 of 3 (Creating a session…)');
    expect(chip()!.title).toBe('Stack: 2 of 3 (Creating a session…)');
    expect(chip()!.textContent).not.toContain('≣');
    expect(chip()!.querySelector('[class*="spin"]')).not.toBeNull();
    await click(chip()!);
    expect(rows()[0].getAttribute('aria-busy')).toBe('true');
    await pressEscape();
    await act(async () => finish(created(302, 9003)));
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBe(302));
    expect(useAppStore.getState().selectedSessionId).toBe(302);
    expect(useAppStore.getState().stackMove).toBeNull();
  });

  it('does not show a spinner on a row when the creation is not from this popover (the row only waits)', async () => {
    await mount();
    await act(async () => {
      void qc.getMutationCache().build(qc, { mutationKey: ['sessionCreate', 'form'], mutationFn: () => new Promise(() => {}) }).execute(undefined);
    });
    await click(chip()!);
    expect(rows().every((r) => r.getAttribute('aria-disabled') === 'true')).toBe(true);
    expect(rows().every((r) => r.getAttribute('aria-busy') === null && r.querySelector('[class*="spin"]') === null)).toBe(true);
    await click(rows()[0]);
    expect(creates()).toHaveLength(0);
    expect(chip()!.getAttribute('aria-busy')).toBeNull();
  });

  it('opens the session a 409 names, and reads the list again', async () => {
    apiPost.mockImplementation(async (path) => {
      // The list that is read again has the session (it was behind).
      sessionsReply = [...sessionsReply, prSession(77, 9003)];
      if (path === '/api/sessions') throw new ApiError(409, 'exists', 77, undefined, undefined, undefined, 'session_already_exists');
      return undefined;
    });
    await mount();
    const before = apiGet.mock.calls.filter(([p]) => p === '/api/sessions').length;
    await click(chip()!);
    await click(rows()[0]);
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBe(77));
    expect(useAppStore.getState().selectedSessionId).toBe(77);
    expect(popover()).toBeNull();
    expect(apiGet.mock.calls.filter(([p]) => p === '/api/sessions').length).toBeGreaterThan(before);
  });

  it('says a failure as a toast, puts the row back and stays open', async () => {
    apiPost.mockRejectedValueOnce(new Error('cannot read the head'));
    await mount();
    await click(chip()!);
    await click(rows()[0]);
    await vi.waitFor(() => expect(toasts()).toHaveLength(1));
    expect(toasts()).toEqual(["Couldn't open the pull request in Review (cannot read the head)"]);
    expect(useAppStore.getState().selectedSessionId).toBe(SESSION_ID);
    expect(popover()).not.toBeNull();
    expect(rows()[0].getAttribute('aria-busy')).toBeNull();
    expect(rows()[0].getAttribute('aria-disabled')).toBeNull();
    expect(rows()[0].querySelector('[class*="spin"]')).toBeNull();
    expect(rows()[0].textContent).toContain('Create');
    expect(useAppStore.getState().stackMove).toBeNull();
  });

  it('shows a spinner on the row while the session to open is read first, then moves (the popover stays open meanwhile)', async () => {
    let answer: (v: unknown) => void = () => {};
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO, OTHER_REPO];
      if (path === '/api/sessions') return sessionsReply;
      if (path === '/api/sessions/301') return new Promise((resolve) => (answer = resolve));
      return new Promise(() => {});
    });
    await mount();
    qc.removeQueries({ queryKey: keys.session(301), exact: true });
    await click(chip()!);
    await click(rows()[2]);
    expect(popover()).not.toBeNull();
    expect(useAppStore.getState().selectedSessionId).toBe(SESSION_ID);
    expect(rows()[2].getAttribute('aria-busy')).toBe('true');
    expect(rows()[2].title).toBe('title 1\nSwitching…');
    expect(rows()[2].querySelector('[class*="spin"]')).not.toBeNull();
    expect(rows()[0].getAttribute('aria-disabled')).toBe('true');
    expect(rows()[0].getAttribute('aria-busy')).toBeNull();
    await click(rows()[0]);
    expect(creates()).toHaveLength(0);
    await act(async () => answer({ ...SESSION_INFO, id: 301 }));
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBe(301));
    expect(useAppStore.getState().selectedSessionId).toBe(301);
    expect(popover()).toBeNull();
    expect(useAppStore.getState().stackMove).toBeNull();
    expect(qc.getQueryData<StackInfo>(keys.stack(301))!.stack!.position).toBe(1);
  });

  it('moves all the same when that read fails, and shows it on the chip when the popover is closed meanwhile', async () => {
    let fail: (e: unknown) => void = () => {};
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO, OTHER_REPO];
      if (path === '/api/sessions') return sessionsReply;
      if (path === '/api/sessions/301') return new Promise((_, reject) => (fail = reject));
      return new Promise(() => {});
    });
    await mount();
    qc.removeQueries({ queryKey: keys.session(301), exact: true });
    await click(chip()!);
    await click(rows()[2]);
    await pressEscape();
    expect(chip()!.getAttribute('aria-busy')).toBe('true');
    expect(chip()!.getAttribute('aria-label')).toBe('Stack: 2 of 3 (Switching…)');
    await act(async () => fail(new Error('boom')));
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBe(301));
    expect(useAppStore.getState().selectedSessionId).toBe(301);
    expect(useAppStore.getState().stackMove).toBeNull();
    expect(toasts()).toEqual([]);
  });

  it('moves when the read does not come in time (OPEN_MODE_READ_MS)', async () => {
    await mount();
    qc.removeQueries({ queryKey: keys.session(301), exact: true });
    await click(chip()!);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await click(rows()[2]);
      await act(async () => void (await vi.advanceTimersByTimeAsync(OPEN_MODE_READ_MS - 100)));
      expect(useAppStore.getState().selectedSessionId).toBe(SESSION_ID);
      expect(rows()[2].getAttribute('aria-busy')).toBe('true');
      await act(async () => void (await vi.advanceTimersByTimeAsync(200)));
      expect(useAppStore.getState().selectedSessionId).toBe(301);
      expect(useAppStore.getState().stackMove).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not move when another session or the Develop mode was chosen while the session is read', async () => {
    let answer: (v: unknown) => void = () => {};
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO, OTHER_REPO];
      if (path === '/api/sessions') return sessionsReply;
      if (path === '/api/sessions/301') return new Promise((resolve) => (answer = resolve));
      return new Promise(() => {});
    });
    sessionsReply = [...sessionsReply, prSession(55, 8000)];
    await mount();
    qc.removeQueries({ queryKey: keys.session(301), exact: true });
    await click(chip()!);
    await click(rows()[2]);
    await act(async () => useAppStore.setState({ selectedSessionId: 55 }));
    await act(async () => answer({ ...SESSION_INFO, id: 301 }));
    await vi.waitFor(() => expect(useAppStore.getState().stackMove).toBeNull());
    expect(useAppStore.getState().selectedSessionId).toBe(55);
    expect(useAppStore.getState().stackMove).toBeNull();
    useAppStore.setState({ selectedSessionId: SESSION_ID, appMode: 'review' });
    qc.removeQueries({ queryKey: keys.session(301), exact: true });
    await click(rows()[2]);
    await act(async () => useAppStore.setState({ appMode: 'develop' }));
    await act(async () => answer({ ...SESSION_INFO, id: 301 }));
    await vi.waitFor(() => expect(useAppStore.getState().stackMove).toBeNull());
    expect(useAppStore.getState().selectedSessionId).toBe(SESSION_ID);
    expect(useAppStore.getState().stackMove).toBeNull();
  });

  it('does not move when the reader went to another session and came back while the session was read or made', async () => {
    let answer: (v: unknown) => void = () => {};
    let finish: (v: unknown) => void = () => {};
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO, OTHER_REPO];
      if (path === '/api/sessions') return sessionsReply;
      if (path === '/api/sessions/301') return new Promise((resolve) => (answer = resolve));
      return new Promise(() => {});
    });
    apiPost.mockImplementation((path) => (path === '/api/sessions' ? new Promise((resolve) => (finish = resolve)) : Promise.resolve(undefined)));
    await mount();
    qc.removeQueries({ queryKey: keys.session(301), exact: true });
    await click(chip()!);
    // The read: away to Develop and back, then the answer.
    await click(rows()[2]);
    await act(async () => useAppStore.setState({ appMode: 'develop' }));
    await act(async () => useAppStore.setState({ appMode: 'review' }));
    await act(async () => answer({ ...SESSION_INFO, id: 301 }));
    await vi.waitFor(() => expect(useAppStore.getState().stackMove).toBeNull());
    expect(useAppStore.getState().selectedSessionId).toBe(SESSION_ID);
    // The creation: to another session and back, then the answer.
    await click(rows()[0]);
    await act(async () => useAppStore.setState({ selectedSessionId: 301 }));
    await act(async () => useAppStore.setState({ selectedSessionId: SESSION_ID }));
    await act(async () => finish(created(302, 9003)));
    await vi.waitFor(() => expect(useAppStore.getState().stackMove).toBeNull());
    expect(useAppStore.getState().selectedSessionId).toBe(SESSION_ID);
  });

  it('does not move when the mode has changed by the time the session is made', async () => {
    let finish: (v: unknown) => void = () => {};
    apiPost.mockImplementation((path) => (path === '/api/sessions' ? new Promise((resolve) => (finish = resolve)) : Promise.resolve(undefined)));
    await mount();
    await click(chip()!);
    await click(rows()[0]);
    useAppStore.setState({ appMode: 'develop' });
    await act(async () => finish(created(302, 9003)));
    await vi.waitFor(() => expect(useAppStore.getState().stackMove).toBeNull());
    const s = useAppStore.getState();
    expect([s.appMode, s.selectedSessionId]).toEqual(['develop', SESSION_ID]);
  });

  it('closes when the session changes or the stack goes', async () => {
    await mount();
    await click(chip()!);
    expect(popover()).not.toBeNull();
    await render(SESSION_ID + 1, { ...SESSION_INFO, id: SESSION_ID + 1 });
    expect(popover()).toBeNull();
    await vi.waitFor(() => expect(chip()).not.toBeNull());
    await click(chip()!);
    expect(popover()).not.toBeNull();
    getStack.mockResolvedValue({ stack: null, poll_interval_secs: 0 });
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.stack(SESSION_ID + 1) });
    });
    await vi.waitFor(() => expect(chip()).toBeNull());
    expect(popover()).toBeNull();
  });

  it('puts the focus on the chip as the popover closes on a choice (nothing is done after the move)', async () => {
    await mount();
    await click(chip()!);
    await click(rows()[2]);
    expect(document.activeElement).toBe(chip());
  });

  it('puts the focus on the chip after a mouse press that left it on <body> (WKWebView), also when the press waited for a creation', async () => {
    let finish: (v: unknown) => void = () => {};
    apiPost.mockImplementation((path) => (path === '/api/sessions' ? new Promise((resolve) => (finish = resolve)) : Promise.resolve(undefined)));
    await mount();
    await click(chip()!);
    // The press: a click focuses the row itself, and a blur (WKWebView puts nothing on a button) is what is left.
    await click(rows()[0]);
    expect(document.activeElement).toBe(rows()[0]);
    act(() => rows()[0].blur());
    expect(document.activeElement).toBe(document.body);
    await act(async () => finish(created(302, 9003)));
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBe(302));
    expect(document.activeElement).toBe(chip());
  });

  describe.each([
    ['the stack link of the popover’s header', () => popover()!.querySelector<HTMLElement>('[data-stack-header] a')!],
    ['a row’s ↗ link', () => popover()!.querySelector<HTMLElement>('[data-stack-line] a')!],
  ])('when the focus is on %s while the press waits for the creation', (_name, pick) => {
    it('puts the focus on the chip as the session opens', async () => {
      let finish: (v: unknown) => void = () => {};
      apiPost.mockImplementation((path) => (path === '/api/sessions' ? new Promise((resolve) => (finish = resolve)) : Promise.resolve(undefined)));
      await mount();
      await click(chip()!);
      await click(rows()[0]);
      expect(rows()[0].getAttribute('aria-busy')).toBe('true');
      const link = pick();
      act(() => link.focus());
      expect(document.activeElement).toBe(link);
      await act(async () => finish(created(302, 9003)));
      await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBe(302));
      expect(document.activeElement).toBe(chip());
    });
  });

  /** A press on the `Open` row of a session that is not read yet: it waits for `answer`. */
  async function pressOpenAndWait() {
    let answer: (v: unknown) => void = () => {};
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO, OTHER_REPO];
      if (path === '/api/sessions') return sessionsReply;
      if (path === '/api/sessions/301') return new Promise((resolve) => (answer = resolve));
      return new Promise(() => {});
    });
    await mount();
    qc.removeQueries({ queryKey: keys.session(301), exact: true });
    await click(chip()!);
    await click(rows()[2]);
    expect(rows()[2].getAttribute('aria-busy')).toBe('true');
    return () => act(async () => answer({ ...SESSION_INFO, id: 301 }));
  }

  it('leaves the focus on <body> when the popover was closed (the focus fell to <body>) while the press waited', async () => {
    const reply = await pressOpenAndWait();
    await pressEscape();
    expect(popover()).toBeNull();
    act(() => chip()!.blur()); // the close gave the chip the focus; the reader clicked on nothing
    expect(document.activeElement).toBe(document.body);
    await reply();
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBe(301));
    expect(document.activeElement).toBe(document.body);
  });

  it('does not take the focus from an element outside the popover while it is still open', async () => {
    const reply = await pressOpenAndWait();
    const other = document.createElement('input');
    document.body.appendChild(other);
    act(() => other.focus());
    expect(popover()).not.toBeNull();
    await reply();
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBe(301));
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it('is closed by Settings, the keyboard shortcuts and Setup opening (their own popover or dialog)', async () => {
    await mount();
    for (const open of [
      () => useAppStore.getState().setSettingsOpen(true),
      () => useAppStore.getState().setHelpOpen(true),
      () => useAppStore.getState().setSetupOpen(true),
    ]) {
      await click(chip()!);
      expect(popover()).not.toBeNull();
      await act(async () => open());
      expect(popover()).toBeNull();
      await act(async () => {
        useAppStore.getState().setSettingsOpen(false);
        useAppStore.getState().setHelpOpen(false);
        useAppStore.getState().setSetupOpen(false);
      });
    }
  });

  it('does not move to the made session when another one was selected meanwhile', async () => {
    let finish: (v: unknown) => void = () => {};
    apiPost.mockImplementation((path) => (path === '/api/sessions' ? new Promise((resolve) => (finish = resolve)) : Promise.resolve(undefined)));
    await mount();
    await click(chip()!);
    await click(rows()[0]);
    await act(async () => useAppStore.setState({ selectedSessionId: 301 }));
    await act(async () => finish(created(302, 9003)));
    await vi.waitFor(() => expect(useAppStore.getState().stackMove).toBeNull());
    expect(useAppStore.getState().selectedSessionId).toBe(301);
  });
});

describe('the stack chip and the … menu', () => {
  const more = () => container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!;
  const stackRow = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.includes('Stack: 2 of 3'));

  it('is the last thing to move there, and the menu’s row opens the same popover anchored to the … button', async () => {
    const overflow = forceHeaderOverflow();
    try {
      await mount();
      await overflow.fire();
      expect(chip()!.parentElement!.className).toContain('hiddenByOverflow');
      await click(more());
      const row = stackRow();
      expect(row).toBeDefined();
      await click(row!);
      expect(popover()).not.toBeNull();
      expect(document.querySelector('[role="menu"]')).toBeNull();
      expect(rows().map((r) => r.getAttribute('data-action'))).toEqual(['create', 'current', 'open']);
      // A move from there closes it and leaves the focus on the … button.
      await click(rows()[2]);
      await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBe(301));
      expect(popover()).toBeNull();
      expect(useAppStore.getState().selectedSessionId).toBe(301);
      expect(document.activeElement).toBe(more());
    } finally {
      overflow.restore();
    }
  });

  it('shows the move that is going on in the menu’s row too (a spinner for the ≣, its name says what)', async () => {
    let finish: (v: unknown) => void = () => {};
    apiPost.mockImplementation((path) => (path === '/api/sessions' ? new Promise((resolve) => (finish = resolve)) : Promise.resolve(undefined)));
    const overflow = forceHeaderOverflow();
    try {
      await mount();
      await overflow.fire();
      await click(more());
      await click(stackRow()!);
      await click(rows()[0]);
      // The popover is open on the … button: the row it came from is not in sight, the button is.
      expect(popover()).not.toBeNull();
      await pressEscape();
      await click(more());
      const row = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.includes('Stack: 2 of 3'))!;
      expect(row.textContent).toContain('Creating a session…');
      expect(row.querySelector('[class*="spin"]')).not.toBeNull();
      expect(row.textContent).not.toContain('≣');
      expect(row.getAttribute('aria-busy')).toBe('true');
      await act(async () => finish(created(302, 9003)));
      await vi.waitFor(() => expect(useAppStore.getState().stackMove).toBeNull());
      expect(useAppStore.getState().stackMove).toBeNull();
    } finally {
      overflow.restore();
    }
  });

  it('closes the popover when the … menu is opened', async () => {
    const overflow = forceHeaderOverflow();
    try {
      await mount();
      await overflow.fire();
      await click(more());
      await click(stackRow()!);
      expect(popover()).not.toBeNull();
      await click(more());
      expect(popover()).toBeNull();
      expect(document.querySelector('[role="menu"]')).not.toBeNull();
    } finally {
      overflow.restore();
    }
  });

  it('closes a popover that is open on the chip when the chip moves into the menu (its anchor changes)', async () => {
    const overflow = forceHeaderOverflow();
    try {
      overflow.set(false);
      await mount();
      await overflow.fire();
      expect(chip()!.parentElement!.className).not.toContain('hiddenByOverflow');
      await click(chip()!);
      expect(popover()).not.toBeNull();
      overflow.set(true);
      await overflow.fire();
      expect(chip()!.parentElement!.className).toContain('hiddenByOverflow');
      expect(popover()).toBeNull();
    } finally {
      overflow.restore();
    }
  });

  it('has no row for it while the chip is not shown', async () => {
    getStack.mockResolvedValue({ stack: null, poll_interval_secs: 0 });
    const overflow = forceHeaderOverflow();
    try {
      await mount(SESSION_INFO, false);
      await vi.waitFor(() => expect(getStack).toHaveBeenCalledWith(SESSION_ID));
      await overflow.fire();
      await click(more());
      expect(stackRow()).toBeUndefined();
    } finally {
      overflow.restore();
    }
  });
});
