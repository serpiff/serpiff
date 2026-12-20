// @vitest-environment happy-dom
//
// The `Open in Develop` button of `HeaderBar` (Issue #1131, docs/design.md §59 「Review のセッションを
// Develop へ移す」): `open` and an External worktree go to the Develop mode at once, `move` and an adopted
// worktree of another place ask in the dialog, and a refusal is said.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  COMMITS_BRANCHES,
  EMPTY_SEARCH,
  EMPTY_SEARCH_NAV,
  FILES,
  OTHER_REPO,
  REPO,
  SESSIONS_QUIET,
  SESSION_INFO,
  SETTINGS,
} from '../../../.storybook/fixtures';
import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import { DiffSourceContext } from '../../lib/diffSource';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { HeaderBar } from './HeaderBar';
import { forceHeaderOverflow } from './headerOverflowTestKit';

const apiGet = vi.hoisted(() => vi.fn<(path: string) => Promise<unknown>>());
const apiPost = vi.hoisted(() => vi.fn<(path: string, body?: unknown) => Promise<unknown>>());
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION_ID = SESSION_INFO.id;
// The move is for a branch session (Issue #1168): a Review PR session is not moved but opens its head branch's Develop session.
const BRANCH = { ...SESSION_INFO, kind: { type: 'local_branch', name: 'noi/fix-login' }, head_label: null, pr_state: null } as typeof SESSION_INFO;
const OTHER_ID = SESSION_ID + 100;
const PLAN = {
  action: 'move',
  branch: 'noi/fix-login',
  upstream: 'origin/noi/fix-login',
  existing_worktree: null,
  existing_worktree_display: null,
  default_name: 'noi-fix-login',
  dest_dir_display: '~/serpiff/workspaces/serpiff',
  refusal: null,
};
// What `GET /api/sessions/{id}/develop` answers (a promise, to hold it back or fail it).
let planGet: (id: string) => Promise<unknown>;
let developGets: string[];
let sessionsReply: typeof SESSIONS_QUIET;
let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function barFor(sessionId: number, info: typeof SESSION_INFO) {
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
            createElement(DiffSourceContext.Provider, { value: { readOnly: false, commit: null, snapshot: null } }, barFor(sessionId, info)),
          ),
        ),
      ),
    );
  });
  await act(async () => {});
}

async function mount(info: typeof SESSION_INFO = BRANCH) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.repos(), [REPO, OTHER_REPO]);
  qc.setQueryData(keys.sessions(), SESSIONS_QUIET);
  qc.setQueryData(keys.files(SESSION_ID), FILES);
  qc.setQueryData(keys.commits(SESSION_ID), COMMITS_BRANCHES);
  qc.setQueryData(keys.settings(), SETTINGS);
  await render(SESSION_ID, info);
}

const developButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Open in Develop"]')!;
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 5));
  });
const dialogText = () => document.querySelector('[role="dialog"]')?.textContent ?? null;
const toastTexts = () => useAppStore.getState().toasts.map((x) => x.text);

async function pressOpenInDevelop() {
  await act(async () => developButton().click());
  await settle();
}

beforeEach(() => {
  // The bar's other queries (setup, sync, ...) are not under test: let them hang instead of failing.
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  developGets = [];
  sessionsReply = SESSIONS_QUIET;
  planGet = async () => PLAN;
  apiGet.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path.endsWith('/develop')) {
      developGets.push(path);
      return planGet(path);
    }
    if (path === '/api/repos') return [REPO, OTHER_REPO];
    if (path === '/api/sessions') return sessionsReply;
    return new Promise(() => {});
  });
  apiPost.mockReset();
  useAppStore.setState({ selectedSessionId: SESSION_ID, appMode: 'review', developSessionId: null, toasts: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

const EXTERNAL = { ...BRANCH, worktree_mode: 'external' } as typeof SESSION_INFO;
const MANAGED = { ...BRANCH, worktree_mode: 'managed' } as typeof SESSION_INFO;
const EXTERNAL_PLAN = { ...PLAN, action: 'adopt', existing_worktree: '/ext', existing_worktree_display: '/ext' };

describe('HeaderBar Open in Develop button', () => {
  it('is in the header bar, with its label as the title', async () => {
    await mount();
    expect(developButton()).toBeTruthy();
    expect(developButton().title).toBe('Open in Develop');
  });

  it('opens the session in the Develop mode at once when it is in the list already', async () => {
    planGet = async () => ({ ...PLAN, action: 'open' });
    await mount();
    await pressOpenInDevelop();
    expect(useAppStore.getState().appMode).toBe('develop');
    expect(useAppStore.getState().developSessionId).toBe(SESSION_ID);
    expect(apiPost).not.toHaveBeenCalled();
    expect(dialogText()).toBeNull();
  });

  it('adopts an External worktree without a dialog, then opens it; the list row is develop: true and the notes are toasts', async () => {
    planGet = async () => EXTERNAL_PLAN;
    apiPost.mockImplementation(async () => {
      // The server has it now: the next read of the list says so.
      sessionsReply = SESSIONS_QUIET.map((x) => (x.id === SESSION_ID ? { ...x, develop: true } : x));
      return { ...SESSION_INFO, develop: true, notes: [{ code: 'not_a_worktree', path: '/x' }] };
    });
    await mount(EXTERNAL);
    await pressOpenInDevelop();
    expect(apiPost).toHaveBeenCalledWith(`/api/sessions/${SESSION_ID}/develop`, {});
    expect(dialogText()).toBeNull();
    expect(useAppStore.getState().appMode).toBe('develop');
    expect(useAppStore.getState().developSessionId).toBe(SESSION_ID);
    expect(toastTexts()).toEqual(['/x is no longer a worktree of the repository, so it was left as it is.']);
    const row = qc.getQueryData<Array<{ id: number; develop: boolean }>>(keys.sessions())?.find((x) => x.id === SESSION_ID);
    expect(row?.develop).toBe(true);
  });

  it('says the failure of that POST as a toast and stays in Review', async () => {
    planGet = async () => EXTERNAL_PLAN;
    apiPost.mockRejectedValue(new ApiError(400, 'x', undefined, undefined, undefined, undefined, 'detached_head'));
    await mount(EXTERNAL);
    await pressOpenInDevelop();
    expect(toastTexts()).toEqual(["This worktree's HEAD is detached. Check out a branch first."]);
    expect(useAppStore.getState().appMode).toBe('review');
  });

  it('offers the session that holds the worktree when that POST says session_already_exists', async () => {
    planGet = async () => EXTERNAL_PLAN;
    apiPost.mockRejectedValue(new ApiError(409, 'exists', 77, undefined, undefined, undefined, 'session_already_exists'));
    await mount(EXTERNAL);
    await pressOpenInDevelop();
    expect(dialogText()).toContain('This worktree is already in the Develop list.');
    const open = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Open that session')!;
    await act(async () => open.click());
    expect(useAppStore.getState().appMode).toBe('develop');
    expect(useAppStore.getState().developSessionId).toBe(77);
  });

  it('asks in the dialog for a Managed session, and does not switch until it is moved', async () => {
    await mount(MANAGED);
    await pressOpenInDevelop();
    expect(dialogText()).toContain('Move to Develop');
    expect(useAppStore.getState().appMode).toBe('review');
  });

  it('asks in the dialog for a Managed session whose branch is in another worktree', async () => {
    planGet = async () => ({ ...PLAN, action: 'adopt', existing_worktree: '/other', existing_worktree_display: '~/other' });
    await mount(MANAGED);
    await pressOpenInDevelop();
    expect(dialogText()).toContain('~/other (already has this branch)');
  });

  it('says a refusal of an External worktree as a toast and stays in Review', async () => {
    planGet = async () => ({ ...EXTERNAL_PLAN, refusal: { code: 'detached_head', message: 'x' } });
    await mount(EXTERNAL);
    await pressOpenInDevelop();
    expect(toastTexts()).toEqual(["This worktree's HEAD is detached. Check out a branch first."]);
    expect(useAppStore.getState().appMode).toBe('review');
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('says a failed GET as a toast with the server message', async () => {
    planGet = async () => {
      throw new ApiError(502, 'GitHub is down');
    };
    await mount(MANAGED);
    await pressOpenInDevelop();
    expect(toastTexts()).toEqual(["Couldn't check whether this session can move to Develop (GitHub is down)"]);
    expect(dialogText()).toBeNull();
  });

  it('a second press while the first is being answered does nothing: the button is off and the GET is made once', async () => {
    let answer!: (v: unknown) => void;
    planGet = () => new Promise((r) => (answer = r));
    await mount(MANAGED);
    await pressOpenInDevelop();
    expect(developButton().disabled).toBe(true);
    await act(async () => developButton().click());
    expect(developGets).toHaveLength(1);
    await act(async () => answer(PLAN));
    await settle();
    expect(dialogText()).toContain('Move to Develop');
  });

  it('drops an answer that comes after another session was chosen, and does not bring it back on return', async () => {
    let answer!: (v: unknown) => void;
    planGet = () => new Promise((r) => (answer = r));
    await mount(MANAGED);
    await pressOpenInDevelop();
    await render(OTHER_ID, { ...MANAGED, id: OTHER_ID });
    await act(async () => answer(PLAN));
    await settle();
    expect(dialogText()).toBeNull();
    await render(SESSION_ID, MANAGED);
    expect(dialogText()).toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('moves a Managed session from the dialog and still opens it in Develop when the bar is gone by then', async () => {
    let finish!: (v: unknown) => void;
    apiPost.mockImplementation(() => new Promise((r) => (finish = r)));
    await mount(MANAGED);
    await pressOpenInDevelop();
    await act(async () => {
      document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(apiPost).toHaveBeenCalledWith(`/api/sessions/${SESSION_ID}/develop`, { name: 'noi-fix-login' });
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => finish({ ...SESSION_INFO, develop: true, notes: [{ code: 'branch_diverged', branch: 'b' }] }));
    await settle();
    expect(useAppStore.getState().appMode).toBe('develop');
    expect(useAppStore.getState().developSessionId).toBe(SESSION_ID);
    expect(toastTexts()).toHaveLength(1);
  });

  it('shows a refusal that names a session as a dialog with only the refusal and its button', async () => {
    planGet = async () => ({
      ...EXTERNAL_PLAN,
      refusal: { code: 'session_already_exists', message: 'x', existing_session_id: 77 },
    });
    await mount(EXTERNAL);
    await pressOpenInDevelop();
    expect(dialogText()).toContain('This worktree is already in the Develop list.');
    expect(dialogText()).not.toContain('Claude chats and terminals');
    expect(dialogText()).not.toContain('Worktree');
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('says that refusal as a toast when another session is shown by the time it comes', async () => {
    let answer!: (v: unknown) => void;
    planGet = () => new Promise((r) => (answer = r));
    await mount(EXTERNAL);
    await pressOpenInDevelop();
    await render(OTHER_ID, { ...EXTERNAL, id: OTHER_ID });
    await act(async () =>
      answer({ ...EXTERNAL_PLAN, refusal: { code: 'session_already_exists', message: 'x', existing_session_id: 77 } }),
    );
    await settle();
    expect(dialogText()).toBeNull();
    expect(toastTexts()).toEqual(['This worktree is already in the Develop list.']);
  });

  it('closes an open dialog when another session is chosen', async () => {
    await mount(MANAGED);
    await pressOpenInDevelop();
    expect(dialogText()).toContain('Move to Develop');
    await render(OTHER_ID, { ...MANAGED, id: OTHER_ID });
    expect(dialogText()).toBeNull();
  });

  it('does not switch to Develop until the repositories have been read again', async () => {
    let releaseRepos!: (v: unknown) => void;
    planGet = async () => EXTERNAL_PLAN;
    apiPost.mockResolvedValue({ ...SESSION_INFO, develop: true, notes: [] });
    await mount(EXTERNAL);
    // From here the repository list takes its time.
    const before = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path) => (path === '/api/repos' ? new Promise((r) => (releaseRepos = r)) : before(path)));
    await pressOpenInDevelop();
    expect(apiPost).toHaveBeenCalled();
    expect(useAppStore.getState().appMode).toBe('review');
    await act(async () => releaseRepos([REPO, OTHER_REPO]));
    await settle();
    expect(useAppStore.getState().appMode).toBe('develop');
  });

  it('adopts without a dialog for any worktree that is not Managed (it stops no process), a Develop one included', async () => {
    planGet = async () => EXTERNAL_PLAN;
    apiPost.mockResolvedValue({ ...SESSION_INFO, develop: true, notes: [] });
    await mount({ ...BRANCH, worktree_mode: 'develop' } as typeof SESSION_INFO);
    await pressOpenInDevelop();
    expect(apiPost).toHaveBeenCalledWith(`/api/sessions/${SESSION_ID}/develop`, {});
    expect(dialogText()).toBeNull();
    expect(useAppStore.getState().appMode).toBe('develop');
  });

  it('gives the focus back to the button when the dialog it opened is closed', async () => {
    // The plan comes in a later task than the press: the click's focus record (`focusReturn`) is gone by then and
    // nothing holds the focus, so only the dialog's `fallbackFocus` can bring it back.
    let answer!: (v: unknown) => void;
    planGet = () => new Promise((r) => (answer = r));
    await mount(MANAGED);
    await pressOpenInDevelop();
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => answer(PLAN));
    await settle();
    expect(document.activeElement).not.toBe(developButton());
    expect(dialogText()).toContain('Move to Develop');
    act(() => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    await settle();
    expect(dialogText()).toBeNull();
    expect(document.activeElement).toBe(developButton());
  });

  describe('once the button has moved into the "…" menu', () => {
    const rowButton = () =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.trim() === 'Open in Develop');
    let overflow: ReturnType<typeof forceHeaderOverflow>;
    beforeEach(() => {
      overflow = forceHeaderOverflow();
    });
    afterEach(() => overflow.restore());

    async function openMenu() {
      await mount(MANAGED);
      await overflow.fire();
      expect(developButton().className).toContain('hiddenByOverflow');
      await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!.click());
    }

    it('has the row off while the plan is read, and reads it once', async () => {
      planGet = () => new Promise(() => {});
      await openMenu();
      await act(async () => rowButton()!.click());
      await settle();
      expect(developGets).toHaveLength(1);
      await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!.click());
      expect(rowButton()!.disabled).toBe(true);
      await act(async () => rowButton()!.click());
      expect(developGets).toHaveLength(1);
    });

    it('gives the focus back to "…" when the dialog is closed', async () => {
      await openMenu();
      await act(async () => rowButton()!.click());
      await settle();
      expect(dialogText()).toContain('Move to Develop');
      act(() => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
      await settle();
      expect(dialogText()).toBeNull();
      expect(document.activeElement).toBe(container.querySelector('button[aria-label="More actions"]'));
    });
  });
});

// A Review PR session is not moved (Issue #1168, docs/design.md §59「Develop と Review のセッションを分ける」).
describe('HeaderBar Open in Develop over a remote connection (docs/design.md §94)', () => {
  it('is not offered on a wide page opened through a .ts.net host', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    useAppStore.setState({ windowWidth: 1920 });
    await mount();
    expect(container.querySelector('button[aria-label="Open in Develop"]')).toBeNull();
  });

  it('is offered on a wide local page', async () => {
    useAppStore.setState({ windowWidth: 1920 });
    await mount();
    expect(developButton()).toBeTruthy();
  });
});

describe('HeaderBar Open in Develop on a Review PR session', () => {
  const PR = SESSION_INFO; // pull_request #412, develop: false, head_label 'mika-dev/storybook'
  const devBranch = (name: string, repoId = SESSION_INFO.repo_id) =>
    ({ ...SESSION_INFO, id: 900, repo_id: repoId, kind: { type: 'local_branch', name }, develop: true, worktree_mode: 'develop', head_label: null, pr_state: null }) as unknown as (typeof SESSIONS_QUIET)[number];

  it('opens the Develop branch session of the PR head branch, keeping the Review session', async () => {
    sessionsReply = [...SESSIONS_QUIET, devBranch('mika-dev/storybook')];
    await mount(PR);
    await act(async () => qc.setQueryData(keys.sessions(), sessionsReply));
    await settle();
    await pressOpenInDevelop();
    const s = useAppStore.getState();
    expect([s.appMode, s.developSessionId, s.selectedSessionId]).toEqual(['develop', 900, SESSION_ID]);
    expect(apiPost).not.toHaveBeenCalled();
    expect(developGets).toEqual([]);
  });

  it('asks for a Develop worktree from the PR in the New worktree dialog when there is no session for its branch', async () => {
    await mount(PR);
    await pressOpenInDevelop();
    // Nothing is sent from here: the dialog does it, and the Review session stays as it is.
    expect(apiPost).not.toHaveBeenCalled();
    expect(developGets).toEqual([]);
    const s = useAppStore.getState();
    expect([s.appMode, s.selectedSessionId, s.developSessionId]).toEqual(['develop', SESSION_ID, null]);
    expect(s.developPrRequest).toEqual({ repoId: SESSION_INFO.repo_id, prNumber: 412, nonce: s.developOpenNonce });
  });

  it('is off for a fork PR, with the reason as its title', async () => {
    await mount({ ...PR, head_label: 'mika:feat' } as typeof SESSION_INFO);
    expect(developButton().disabled).toBe(true);
    expect(developButton().title).toBe('This pull request is from a fork, so it has no Develop worktree');
  });

  it('is off for a merged PR with no Develop session, with the reason as its title', async () => {
    await mount({ ...PR, pr_state: 'merged' } as typeof SESSION_INFO);
    expect(developButton().disabled).toBe(true);
    expect(developButton().title).toBe("This pull request is closed or merged, so a Develop worktree can't be made from it");
  });

  it('opens the Develop session of a merged PR\'s head branch when there is one', async () => {
    sessionsReply = [...SESSIONS_QUIET, devBranch('mika-dev/storybook')];
    await mount({ ...PR, pr_state: 'merged' } as typeof SESSION_INFO);
    await act(async () => qc.setQueryData(keys.sessions(), sessionsReply));
    await settle();
    expect(developButton().disabled).toBe(false);
    await pressOpenInDevelop();
    expect(useAppStore.getState().developSessionId).toBe(900);
  });

  it('still moves a Develop PR session (Issue #1131) as before: the plan is read', async () => {
    await mount({ ...PR, develop: true } as typeof SESSION_INFO);
    await pressOpenInDevelop();
    expect(developGets).toHaveLength(1);
  });
});
