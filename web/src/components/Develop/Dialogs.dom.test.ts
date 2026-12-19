// @vitest-environment happy-dom
//
// The Develop mode's dialogs (docs/design.md §59 「作成」「削除」): New worktree (Name follows Branch,
// the request, the 409s) and Delete (409 `worktree_dirty` → `Delete anyway`).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import type { ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { useAppStore } from '../../store';
import type { DevelopRow } from '../../lib/develop';
import { DeleteWorktreeDialog } from './DeleteWorktreeDialog';
import { MoveToDevelopDialog } from './MoveToDevelopDialog';
import { NewWorktreeDialog } from './NewWorktreeDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiDelete = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
  apiDelete: (path: string) => apiDelete(path),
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
  develop_worktree_dir: '/home/u/serpiff/workspaces/serpiff',
  develop_worktree_dir_display: '~/serpiff/workspaces/serpiff',
  clone_branch: null,
  clone_session_id: null,
  clone_missing: false,
  display_path: '/r',
  default_base_ref: 'origin/main',
  default_base_ref_source: 'origin_head',
  setup_script: null,
};

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
  apiDelete.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/repos') return [REPO];
    if (path === '/api/sessions') return [];
    throw new Error(`unexpected GET ${path}`);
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

async function render(node: unknown, props: Record<string, unknown>) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(node as ComponentType<Record<string, unknown>>, props)));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5));
  });
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function typeInto(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submit(form: HTMLFormElement) {
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5));
  });
}

const input = (id: string) => document.getElementById(id) as HTMLInputElement;
const form = () => document.querySelector('form') as HTMLFormElement;
const alertText = () => document.querySelector('[role="alert"]')?.textContent ?? null;

describe('NewWorktreeDialog', () => {
  const props = () => ({ onClose: vi.fn(), onCreated: vi.fn(), onCreating: vi.fn() });
  // A worktree that is made is made in the background: its failure is a toast, not a line in the dialog (§59 「作成を裏で進める」).
  const toastTexts = () => useAppStore.getState().toasts.map((x) => x.text);
  beforeEach(() => useAppStore.setState({ toasts: [] }));

  it('takes Name from Branch, shows it in the path line and opens the Name field on Change name', async () => {
    await render(NewWorktreeDialog, props());
    expect(input('nwd-name')).toBeNull();
    await typeInto(input('nwd-branch'), 'noi/fix-login');
    expect(document.body.textContent).toContain('Created at ~/serpiff/workspaces/serpiff/noi-fix-login');
    await click([...document.querySelectorAll('button')].find((b) => b.textContent === 'Change name')!);
    expect(input('nwd-name').value).toBe('noi-fix-login');
    await typeInto(input('nwd-name'), 'login');
    await typeInto(input('nwd-branch'), 'noi/fix-login-2');
    expect(input('nwd-name').value).toBe('login');
    expect(document.body.textContent).toContain('~/serpiff/workspaces/serpiff/login');
  });

  it('starts Base on origin/<default branch>', async () => {
    await render(NewWorktreeDialog, props());
    expect(document.getElementById('nwd-base')!.textContent).toBe('origin/main');
  });

  it('creates with name, branch and no base_ref while Base is the default, then reports the session', async () => {
    const p = props();
    apiPost.mockResolvedValue({ id: 8, notes: [] });
    await render(NewWorktreeDialog, p);
    await typeInto(input('nwd-branch'), 'noi/fix-login');
    await submit(form());
    expect(apiPost).toHaveBeenCalledWith('/api/repos/1/develop', { name: 'noi-fix-login', branch: 'noi/fix-login' });
    // A worktree that is made does not wait in the dialog: the screen is told at once, with the creation's key, the name and the repository.
    expect(p.onCreating).toHaveBeenCalledWith(expect.any(String), 'noi-fix-login', 1);
    expect(p.onCreated).not.toHaveBeenCalled();
    expect(useAppStore.getState().lastRepoId).toBe(1);
  });

  it('checks the branch and the name before asking the server, opening the Name field for the name', async () => {
    await render(NewWorktreeDialog, props());
    await submit(form());
    expect(alertText()).toBe('Enter a branch.');
    expect(input('nwd-name')).toBeNull();
    // Nothing of this branch is fit for a directory name: the Name field opens to ask for one.
    await typeInto(input('nwd-branch'), 'ログイン');
    await submit(form());
    expect(alertText()).toBe('Enter a name.');
    expect(input('nwd-name').value).toBe('');
    await typeInto(input('nwd-name'), 'a b');
    await submit(form());
    expect(alertText()).toContain('Name can use letters');
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('says so in a toast on a 409 path_exists and a 409 branch_exists (a creation runs in the background)', async () => {
    const p = props();
    await render(NewWorktreeDialog, p);
    await typeInto(input('nwd-branch'), 'taken');
    apiPost.mockRejectedValueOnce(new ApiError(409, 'path already exists', undefined, undefined, undefined, undefined, 'path_exists'));
    await submit(form());
    expect(toastTexts()).toEqual(["Couldn't create taken: ~/serpiff/workspaces/serpiff/taken already exists."]);
    apiPost.mockRejectedValueOnce(new ApiError(409, 'branch already exists', undefined, undefined, undefined, undefined, 'branch_exists'));
    await submit(form());
    expect(toastTexts().at(-1)).toBe("Couldn't create taken: The branch taken was created or taken by another worktree after the check.");
    expect(p.onCreated).not.toHaveBeenCalled();
  });

  it('changing the repository puts Base back to the new repository\'s default', async () => {
    const other = { ...REPO, id: 2, name: 'orca', display_path: '/o', default_base_ref: 'origin/develop' };
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO, other];
      if (path === '/api/sessions') return [];
      throw new Error(`unexpected GET ${path}`);
    });
    await render(NewWorktreeDialog, props());
    expect(document.getElementById('nwd-base')!.textContent).toBe('origin/main');
    const select = document.getElementById('nwd-repo') as HTMLSelectElement;
    await act(async () => {
      select.value = '2';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(document.getElementById('nwd-base')!.textContent).toBe('origin/develop');
  });

  describe('the + beside Repository (§1 入口 3)', () => {
    const OTHER = { ...REPO, id: 2, name: 'orca', display_path: '/o', default_base_ref: 'origin/develop' };
    let repos: unknown[];
    beforeEach(() => {
      repos = [REPO];
      useAppStore.setState({ lastRepoId: 1 });
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/repos/1/branches') return { branches: [] };
        if (path === '/api/repos') return repos;
        if (path === '/api/sessions') return [];
        throw new Error(`unexpected GET ${path}`);
      });
    });
    const plus = () => document.querySelector('button[aria-label="New repository"]') as HTMLButtonElement;
    const repoSelect = () => document.getElementById('nwd-repo') as HTMLSelectElement;
    const dialogs = () => document.querySelectorAll('[role="dialog"]');

    async function registerPath(path: string) {
      await click(plus());
      expect(dialogs()).toHaveLength(2);
      await typeInto(input('nrd-path'), path);
      await submit(document.querySelectorAll('form')[1] as HTMLFormElement);
    }

    it('registers a repository, chooses it, remembers it and puts Base on its default', async () => {
      await render(NewWorktreeDialog, props());
      expect(document.getElementById('nwd-base')!.textContent).toBe('origin/main');
      // Base moved off the default and an error showing: both go once the new repository is chosen.
      await click(document.getElementById('nwd-base')!);
      const filter = document.querySelector('input[aria-label="Filter branches or enter a name"]') as HTMLInputElement;
      await typeInto(filter, 'origin/feature');
      await submit(filter.closest('form') as HTMLFormElement);
      expect(document.getElementById('nwd-base')!.textContent).toBe('origin/feature');
      await submit(form());
      expect(alertText()).toBe('Enter a branch.');
      apiPost.mockImplementation(async (path) => {
        if (path === '/api/repos') {
          repos = [REPO, OTHER];
          return OTHER;
        }
        throw new Error(`unexpected POST ${path}`);
      });
      await registerPath('/o');
      expect(apiPost).toHaveBeenCalledWith('/api/repos', { path: '/o' });
      expect(alertText()).toBeNull();
      expect(dialogs()).toHaveLength(1);
      expect(repoSelect().value).toBe('2');
      expect(useAppStore.getState().lastRepoId).toBe(2);
      expect(document.getElementById('nwd-base')!.textContent).toBe('origin/develop');
    });

    it('chooses the existing repository on a 409 existing_repo_id', async () => {
      repos = [REPO, OTHER];
      await render(NewWorktreeDialog, { ...props(), initialRepoId: 1 });
      apiPost.mockRejectedValueOnce(new ApiError(409, 'already', undefined, 2));
      await registerPath('/o');
      expect(dialogs()).toHaveLength(1);
      expect(repoSelect().value).toBe('2');
      expect(useAppStore.getState().lastRepoId).toBe(2);
    });

    it('Escape closes only the New repository dialog; the New worktree dialog stays', async () => {
      const p = props();
      await render(NewWorktreeDialog, p);
      plus().focus();
      await click(plus());
      expect(dialogs()).toHaveLength(2);
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(dialogs()).toHaveLength(1);
      expect(p.onClose).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(plus());
    });
  });

  it('says why a managed worktree or a detached one cannot be added, and words the notes of a creation', async () => {
    const p = props();
    await render(NewWorktreeDialog, p);
    await typeInto(input('nwd-branch'), 'x');
    apiPost.mockRejectedValueOnce(new ApiError(400, 'm', undefined, undefined, undefined, undefined, 'managed_worktree'));
    await submit(form());
    expect(toastTexts().at(-1)).toContain('belongs to a review session');
    apiPost.mockRejectedValueOnce(new ApiError(400, 'm', undefined, undefined, undefined, undefined, 'detached_head'));
    await submit(form());
    expect(toastTexts().at(-1)).toContain('HEAD is detached');
  });

  it('names the config keys when the roots clash (400 develop_root_conflict)', async () => {
    await render(NewWorktreeDialog, props());
    await typeInto(input('nwd-branch'), 'x');
    apiPost.mockRejectedValueOnce(new ApiError(400, 'm', undefined, undefined, undefined, undefined, 'develop_root_conflict'));
    await submit(form());
    expect(toastTexts().at(-1)).toContain('develop_worktree_root');
    expect(toastTexts().at(-1)).toContain('worktree_root');
  });

  it('409 with existing_session_id says the branch already has a session', async () => {
    await render(NewWorktreeDialog, props());
    await typeInto(input('nwd-branch'), 'x');
    apiPost.mockRejectedValueOnce(new ApiError(409, 'a session for branch x already exists', 4));
    await submit(form());
    expect(toastTexts()).toEqual(["Couldn't create x: A session for this branch already exists in Review. Delete it in Review, then you can make a worktree here."]);
  });

  it('409 with existing_session_id of a Develop session says the worktree is in the Develop list', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO];
      if (path === '/api/sessions') return [{ id: 4, develop: true }];
      throw new Error(`unexpected GET ${path}`);
    });
    await render(NewWorktreeDialog, props());
    await typeInto(input('nwd-branch'), 'x');
    apiPost.mockRejectedValueOnce(new ApiError(409, 'a session for branch x already exists', 4));
    await submit(form());
    expect(toastTexts()).toEqual(["Couldn't create x: A worktree for this branch is already in the Develop list. Delete that row in the list, then you can make one here."]);
  });

  describe('the Branch decision (§59 「`Branch` の判定」)', () => {
    type Answer = unknown | Error;
    let answers: Map<string, Answer>;
    let asked: string[];
    let sessions: unknown[];
    const TARGET = '/api/repos/1/develop/target?';
    const base = { worktree: null, pull_request: null };
    // Fake timers that also follow the clock, so the 300ms is stepped through, not slept through.
    const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    const rested = async () => {
      await wait(340);
      await wait(20);
    };
    const line = () => document.querySelector('[data-testid="nwd-target"]')?.textContent ?? null;
    const buttonLabels = () => [...document.querySelectorAll('button[type="submit"]')].map((b) => b.textContent);
    const submitButton = () => document.querySelector('button[type="submit"]') as HTMLButtonElement;
    const hasBase = () => document.getElementById('nwd-base') !== null;
    const pathLine = () => [...document.querySelectorAll('span')].find((e) => e.textContent?.startsWith('Created at'))?.textContent ?? null;

    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      answers = new Map();
      asked = [];
      sessions = [];
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/repos') return [REPO];
        if (path === '/api/sessions') return sessions;
        if (path.startsWith(TARGET)) {
          asked.push(path.slice(TARGET.length));
          const a = answers.get(path.slice(TARGET.length));
          if (a instanceof Error) throw a;
          if (a !== undefined) return a;
        }
        throw new Error(`unexpected GET ${path}`);
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function chooseBase(name: string) {
      await click(document.getElementById('nwd-base')!);
      const filter = document.querySelector('input[aria-label="Filter branches or enter a name"]') as HTMLInputElement;
      await typeInto(filter, name);
      await submit(filter.closest('form') as HTMLFormElement);
    }

    it('asks 300ms after typing stops, once, and not at all while the input is empty', async () => {
      answers.set('branch=noi%2Fx', { kind: 'new', branch: 'noi/x', ...base });
      await render(NewWorktreeDialog, props());
      await rested();
      expect(asked).toEqual([]);
      await typeInto(input('nwd-branch'), 'noi/');
      await wait(150);
      await typeInto(input('nwd-branch'), 'noi/x');
      await wait(150);
      expect(asked).toEqual([]);
      await rested();
      expect(asked).toEqual(['branch=noi%2Fx']);
    });

    it('new: keeps Base and the path row, and the button says Create', async () => {
      answers.set('branch=noi%2Fx', { kind: 'new', branch: 'noi/x', ...base });
      await render(NewWorktreeDialog, props());
      await typeInto(input('nwd-branch'), 'noi/x');
      await rested();
      expect(line()).toBeNull();
      expect(hasBase()).toBe(true);
      expect(pathLine()).toBe('Created at ~/serpiff/workspaces/serpiff/noi-x');
      expect(buttonLabels()).toEqual(['Create']);
    });

    it('worktree: shows the worktree, no Base and no path row, the button says Open, and adopts it by path', async () => {
      const p = props();
      apiPost.mockResolvedValue({ id: 3, notes: [] });
      answers.set('branch=noi%2Fx', {
        kind: 'worktree',
        branch: 'noi/x',
        worktree: { path: '/w/x', display_path: '~/w/x', session_id: 3 },
        pull_request: null,
      });
      await render(NewWorktreeDialog, p);
      await typeInto(input('nwd-branch'), 'noi/x');
      await rested();
      expect(line()).toBe('⎇ Uses the existing worktree: ~/w/x');
      expect(hasBase()).toBe(false);
      expect(pathLine()).toBeNull();
      expect(buttonLabels()).toEqual(['Open']);
      await submit(form());
      // Judged again by the server (it may have changed since the line was shown); the name is ignored there.
      expect(apiPost).toHaveBeenCalledWith('/api/repos/1/develop', { name: 'noi-x', branch: 'noi/x' });
      expect(p.onCreated).toHaveBeenCalledWith({ id: 3, notes: [] });
    });

    it('branch and remote_branch: say where from, keep the path row (and Change name), no Base', async () => {
      answers.set('branch=a', { kind: 'branch', branch: 'a', ...base });
      answers.set('branch=b', { kind: 'remote_branch', branch: 'b', ...base });
      await render(NewWorktreeDialog, props());
      await typeInto(input('nwd-branch'), 'a');
      await rested();
      expect(line()).toBe('Creates a worktree from the branch a');
      expect(hasBase()).toBe(false);
      expect(pathLine()).toBe('Created at ~/serpiff/workspaces/serpiff/a');
      expect([...document.querySelectorAll('button')].some((b) => b.textContent === 'Change name')).toBe(true);
      expect(buttonLabels()).toEqual(['Create']);
      await typeInto(input('nwd-branch'), 'b');
      await rested();
      expect(line()).toBe('Creates a worktree from origin/b');
    });

    it('new: sends name and branch, and base_ref only when Base was changed', async () => {
      apiPost.mockResolvedValue({ id: 8, notes: [] });
      answers.set('branch=noi%2Fx', { kind: 'new', branch: 'noi/x', ...base });
      await render(NewWorktreeDialog, props());
      await typeInto(input('nwd-branch'), 'noi/x');
      await rested();
      await submit(form());
      expect(apiPost).toHaveBeenLastCalledWith('/api/repos/1/develop', { name: 'noi-x', branch: 'noi/x' });
      await chooseBase('origin/feature');
      await submit(form());
      expect(apiPost).toHaveBeenLastCalledWith('/api/repos/1/develop', { name: 'noi-x', branch: 'noi/x', base_ref: 'origin/feature' });
    });

    it('Open (an existing worktree) waits in the dialog and says a failure there, not in a toast', async () => {
      const p = props();
      answers.set('branch=noi%2Fx', {
        kind: 'worktree',
        branch: 'noi/x',
        worktree: { path: '/w/x', display_path: '~/w/x', session_id: 3 },
        pull_request: null,
      });
      await render(NewWorktreeDialog, p);
      await typeInto(input('nwd-branch'), 'noi/x');
      await rested();
      apiPost.mockRejectedValueOnce(new ApiError(400, 'm', undefined, undefined, undefined, undefined, 'detached_head'));
      await submit(form());
      expect(alertText()).toContain('HEAD is detached');
      expect(p.onCreating).not.toHaveBeenCalled();
      expect(useAppStore.getState().toasts).toEqual([]);
    });

    it('path_exists: opens the Name field with the error without taking the focus, and Create is off', async () => {
      answers.set('branch=noi%2Fx', { kind: 'new', branch: 'noi/x', ...base, path_exists: true });
      await render(NewWorktreeDialog, props());
      input('nwd-branch').focus();
      await typeInto(input('nwd-branch'), 'noi/x');
      expect(input('nwd-name')).toBeNull();
      await rested();
      expect(input('nwd-name').value).toBe('noi-x');
      expect(alertText()).toBe('~/serpiff/workspaces/serpiff/noi-x already exists.');
      expect(submitButton().disabled).toBe(true);
      expect(document.activeElement).toBe(input('nwd-branch'));
    });

    it('path_exists is not said for kind worktree', async () => {
      answers.set('branch=noi%2Fx', {
        kind: 'worktree',
        branch: 'noi/x',
        worktree: { path: '/w/x', display_path: '~/w/x', session_id: 3 },
        pull_request: null,
        path_exists: true,
      });
      await render(NewWorktreeDialog, props());
      await typeInto(input('nwd-branch'), 'noi/x');
      await rested();
      expect(alertText()).toBeNull();
      expect(submitButton().disabled).toBe(false);
    });

    it('existing_session_id (a Review session has the branch): says the 409\'s text in the dialog and Create is off; Enter before the answer stops there too', async () => {
      const p = props();
      answers.set('branch=noi%2Fx', { kind: 'branch', branch: 'noi/x', ...base, existing_session_id: 4 });
      await render(NewWorktreeDialog, p);
      await typeInto(input('nwd-branch'), 'noi/x');
      await rested();
      expect(alertText()).toContain('already exists in Review');
      expect(submitButton().disabled).toBe(true);
      // Enter before the answer (typed again, not rested): the answer stops it in the dialog.
      await typeInto(input('nwd-branch'), 'noi/y');
      answers.set('branch=noi%2Fy', { kind: 'branch', branch: 'noi/y', ...base, existing_session_id: 5 });
      await submit(form());
      expect(alertText()).toContain('already exists in Review');
      expect(apiPost).not.toHaveBeenCalled();
      expect(p.onCreating).not.toHaveBeenCalled();
    });

    it('existing_session_id of a Develop session (a row left after its directory was removed): says it is in the Develop list and Create is off', async () => {
      sessions = [{ id: 4, develop: true }];
      answers.set('branch=noi%2Fx', { kind: 'branch', branch: 'noi/x', ...base, existing_session_id: 4 });
      await render(NewWorktreeDialog, props());
      await typeInto(input('nwd-branch'), 'noi/x');
      await rested();
      expect(alertText()).toContain('already in the Develop list');
      expect(submitButton().disabled).toBe(true);
    });

    it('a creation of this window with the same repository and Name in flight counts as path_exists', async () => {
      const p = props();
      apiPost.mockReturnValue(new Promise(() => {}));
      answers.set('branch=noi%2Fx', { kind: 'new', branch: 'noi/x', ...base });
      await render(NewWorktreeDialog, p);
      await typeInto(input('nwd-branch'), 'noi/x');
      await rested();
      await submit(form());
      expect(p.onCreating).toHaveBeenCalledTimes(1);
      // The same Name again (the dialog is still up in this test): its path is taken by the creation in flight.
      expect(alertText()).toBe('~/serpiff/workspaces/serpiff/noi-x already exists.');
      expect(input('nwd-name').value).toBe('noi-x');
      expect(submitButton().disabled).toBe(true);
      // Another Name is free.
      await typeInto(input('nwd-name'), 'other');
      expect(alertText()).toBeNull();
      expect(submitButton().disabled).toBe(false);
    });

    it('Enter before the answer stops on a creation of the same Name in flight, with no second POST', async () => {
      const p = props();
      apiPost.mockReturnValue(new Promise(() => {}));
      answers.set('branch=noi%2Fx', { kind: 'new', branch: 'noi/x', ...base });
      answers.set('branch=noi%2Fy', { kind: 'new', branch: 'noi/y', ...base });
      await render(NewWorktreeDialog, p);
      await typeInto(input('nwd-branch'), 'noi/x');
      await rested();
      await submit(form());
      expect(p.onCreating).toHaveBeenCalledTimes(1);
      await typeInto(input('nwd-branch'), 'noi/y');
      await rested();
      await typeInto(input('nwd-branch'), 'noi/x');
      await submit(form());
      expect(alertText()).toBe('~/serpiff/workspaces/serpiff/noi-x already exists.');
      expect(apiPost).toHaveBeenCalledTimes(1);
      expect(p.onCreating).toHaveBeenCalledTimes(1);
    });

    it('when the path and a Review session both apply, the path is said, whether the answer was there or Enter came first', async () => {
      const p = props();
      answers.set('branch=noi%2Fx', { kind: 'branch', branch: 'noi/x', ...base, path_exists: true, existing_session_id: 4 });
      answers.set('branch=noi%2Fy', { kind: 'branch', branch: 'noi/y', ...base, path_exists: true, existing_session_id: 4 });
      await render(NewWorktreeDialog, p);
      await typeInto(input('nwd-branch'), 'noi/x');
      await rested();
      expect(alertText()).toBe('~/serpiff/workspaces/serpiff/noi-x already exists.');
      await typeInto(input('nwd-branch'), 'noi/y');
      await submit(form());
      expect(alertText()).toBe('~/serpiff/workspaces/serpiff/noi-y already exists.');
      expect(apiPost).not.toHaveBeenCalled();
    });

    it('when a creation of the repository ends, the answer is asked again (its directory exists now)', async () => {
      let finish!: (v: unknown) => void;
      apiPost.mockReturnValue(new Promise((r) => (finish = r)));
      answers.set('branch=noi%2Fx', { kind: 'new', branch: 'noi/x', ...base });
      await render(NewWorktreeDialog, props());
      await typeInto(input('nwd-branch'), 'noi/x');
      await rested();
      await submit(form());
      const before = asked.length;
      answers.set('branch=noi%2Fx', { kind: 'new', branch: 'noi/x', ...base, path_exists: true });
      await act(async () => {
        finish({ id: 8, kind: { type: 'local_branch', name: 'noi/x' }, notes: [] });
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(asked.length).toBeGreaterThan(before);
      expect(alertText()).toBe('~/serpiff/workspaces/serpiff/noi-x already exists.');
      expect(submitButton().disabled).toBe(true);
    });

    it('asks with name only for a valid Name typed by hand, after the same 300ms, keeping the lines meanwhile', async () => {
      answers.set('branch=noi%2Fx', { kind: 'branch', branch: 'noi/x', ...base });
      answers.set('branch=noi%2Fx&name=login', { kind: 'branch', branch: 'noi/x', ...base, path_exists: true });
      await render(NewWorktreeDialog, props());
      await typeInto(input('nwd-branch'), 'noi/x');
      await rested();
      expect(asked).toEqual(['branch=noi%2Fx']);
      await click([...document.querySelectorAll('button')].find((b) => b.textContent === 'Change name')!);
      // An invalid Name (and an empty one) is not sent.
      await typeInto(input('nwd-name'), 'a b');
      await rested();
      await typeInto(input('nwd-name'), '');
      await rested();
      expect(asked).toEqual(['branch=noi%2Fx']);
      await typeInto(input('nwd-name'), 'login');
      await wait(150);
      expect(asked).toEqual(['branch=noi%2Fx']);
      await rested();
      expect(asked).toEqual(['branch=noi%2Fx', 'branch=noi%2Fx&name=login']);
      expect(alertText()).toBe('~/serpiff/workspaces/serpiff/login already exists.');
      // The next Name: the old answer's path error does not stay for it, nor does the line under Branch go.
      await typeInto(input('nwd-name'), 'login2');
      expect(line()).toBe('Creates a worktree from the branch noi/x');
      expect(alertText()).toBeNull();
    });

    describe('the PR and branch pickers next to Branch or PR', () => {
      const pickerButton = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === label)!;
      const pickerInput = () => [...document.querySelectorAll('[role="dialog"]')].at(-1)!.querySelector('form input') as HTMLInputElement;
      const opened = async (label: string) => {
        await click(pickerButton(label));
        await wait(20);
      };
      const PULLS = '/api/repos/1/pulls';
      const entry = (number: number, session_id: number | null) => ({
        number,
        title: `Title ${number}`,
        draft: false,
        updated_at: '2026-10-01T00:00:00Z',
        author: { login: 'mika-dev', avatar_url: '' },
        session_id,
        state: 'open',
        labels: [],
        labels_total: 0,
        review_decision: null,
      });

      beforeEach(() => {
        const inner = apiGet.getMockImplementation()!;
        apiGet.mockImplementation(async (path) => {
          if (path === PULLS) {
            return {
              review_requested: [entry(7, 3)],
              review_requested_total: 1,
              yours: [entry(8, null)],
              yours_total: 1,
              assigned: [],
              assigned_total: 0,
            };
          }
          if (path === '/api/repos/1/branches') {
            return {
              branches: [{ name: 'noi/fix', head_sha: 'a'.repeat(40), committed_at: '2026-10-01T00:00:00Z', subject: 'Fix it', worktree: null, session_id: 4 }],
              total: 1,
            };
          }
          return inner(path);
        });
      });

      it('PR... opens the PR picker, a chosen row goes into the input as #<number> and the judgement runs', async () => {
        answers.set('pr=8', { kind: 'new', branch: 'noi/pr-8', ...base, pull_request: { number: 8, title: 'Title 8' } });
        await render(NewWorktreeDialog, props());
        await opened('PR…');
        const row = document.querySelector('button[aria-label*="pull request #8"]')!;
        await click(row);
        expect(input('nwd-branch').value).toBe('#8');
        expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
        await rested();
        expect(asked).toEqual(['pr=8']);
      });

      it('a PR with a session in Review is chosen too, not opened', async () => {
        const props1 = props();
        await render(NewWorktreeDialog, props1);
        await opened('PR…');
        // Read as "use", not "open session": the row is a choice here.
        const row = document.querySelector('button[aria-label*="pull request #7"]')!;
        expect(row.getAttribute('aria-label')).toMatch(/^Use pull request #7/);
        await click(row);
        expect(input('nwd-branch').value).toBe('#7');
        expect(props1.onCreated).not.toHaveBeenCalled();
        expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
      });

      it('confirming an empty input closes the picker and leaves the input as it was', async () => {
        await render(NewWorktreeDialog, props());
        await typeInto(input('nwd-branch'), 'noi/keep');
        await opened('Branch…');
        await typeInto(pickerInput(), '');
        await submit(pickerInput().closest('form') as HTMLFormElement);
        expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
        expect(input('nwd-branch').value).toBe('noi/keep');
      });

      it('closing puts the focus back on the button that opened it, Escape too, and New worktree stays', async () => {
        const props1 = props();
        await render(NewWorktreeDialog, props1);
        await opened('PR…');
        await click(document.querySelector('button[aria-label*="pull request #8"]')!);
        await wait(20);
        expect(document.activeElement).toBe(pickerButton('PR…'));
        await opened('Branch…');
        await act(async () => {
          pickerInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        await wait(20);
        expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
        expect(props1.onClose).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(pickerButton('Branch…'));
      });

      it('a name changed by hand stays after a choice from a picker', async () => {
        await render(NewWorktreeDialog, props());
        await typeInto(input('nwd-branch'), 'noi/fi');
        await click([...document.querySelectorAll('button')].find((b) => b.textContent === 'Change name')!);
        await typeInto(input('nwd-name'), 'mine');
        await opened('Branch…');
        await click(document.querySelector('button[aria-label*="noi/fix"]')!);
        expect(input('nwd-branch').value).toBe('noi/fix');
        expect(input('nwd-name').value).toBe('mine');
      });

      it('Branch... opens the branch picker with the typed name, and a row with a session is chosen', async () => {
        await render(NewWorktreeDialog, props());
        await typeInto(input('nwd-branch'), 'noi/f');
        await opened('Branch…');
        const filter = pickerInput();
        expect(filter.value).toBe('noi/f');
        const row = document.querySelector('button[aria-label*="noi/fix"]')!;
        expect(row.getAttribute('aria-label')).toMatch(/^Use branch noi\/fix/);
        await click(row);
        expect(input('nwd-branch').value).toBe('noi/fix');
      });

      it('PR... starts from the number of a typed #<number>', async () => {
        await render(NewWorktreeDialog, props());
        await typeInto(input('nwd-branch'), '#12');
        await opened('PR…');
        expect(pickerInput().value).toBe('12');
      });

      it('are disabled while there is no repository', async () => {
        apiGet.mockImplementation(async (path) => {
          if (path === '/api/repos') return [];
          throw new Error(`unexpected GET ${path}`);
        });
        await render(NewWorktreeDialog, props());
        expect((pickerButton('PR…') as HTMLButtonElement).disabled).toBe(true);
        expect((pickerButton('Branch…') as HTMLButtonElement).disabled).toBe(true);
      });
    });

    it('an existing branch does not send a base_ref even after Base was changed for an earlier input', async () => {
      apiPost.mockResolvedValue({ id: 8, notes: [] });
      answers.set('branch=old', { kind: 'branch', branch: 'old', ...base });
      await render(NewWorktreeDialog, props());
      await chooseBase('origin/feature');
      await typeInto(input('nwd-branch'), 'old');
      await rested();
      expect(hasBase()).toBe(false);
      await submit(form());
      expect(apiPost).toHaveBeenCalledWith('/api/repos/1/develop', { name: 'old', branch: 'old' });
    });

    it('a worktree whose branch gives no usable name asks for a name instead of sending a made-up one', async () => {
      answers.set('branch=%E3%83%AD%E3%82%B0%E3%82%A4%E3%83%B3', {
        kind: 'worktree',
        branch: 'ログイン',
        worktree: { path: '/w/l', display_path: '~/w/l', session_id: null },
        pull_request: null,
      });
      await render(NewWorktreeDialog, props());
      await typeInto(input('nwd-branch'), 'ログイン');
      await rested();
      await submit(form());
      expect(alertText()).toBe('Enter a name.');
      expect(input('nwd-name')).not.toBeNull();
      expect(apiPost).not.toHaveBeenCalled();
    });

    it('typing the same text again within 300ms waits again from the last key', async () => {
      answers.set('branch=a', { kind: 'new', branch: 'a', ...base });
      await render(NewWorktreeDialog, props());
      await typeInto(input('nwd-branch'), 'a');
      await wait(250);
      await typeInto(input('nwd-branch'), 'ab');
      await wait(100);
      await typeInto(input('nwd-branch'), 'a');
      await wait(250);
      expect(asked).toEqual([]);
      await rested();
      expect(asked).toEqual(['branch=a']);
    });

    it('wires the line to Branch for screen readers: one polite region, described by, invalid on a PR error', async () => {
      answers.set('pr=12', new ApiError(400, 'm', undefined, undefined, undefined, undefined, 'fork_pull_request'));
      await render(NewWorktreeDialog, props());
      const region = document.getElementById('nwd-target-region')!;
      expect(region.getAttribute('aria-live')).toBe('polite');
      expect(input('nwd-branch').getAttribute('aria-describedby')).toBe('nwd-target-region');
      expect(input('nwd-branch').getAttribute('aria-invalid')).toBe('false');
      await typeInto(input('nwd-branch'), '#12');
      await rested();
      expect(input('nwd-branch').getAttribute('aria-invalid')).toBe('true');
      expect(region.textContent).toContain('from a fork');
    });

    it('says a 400 about the branch name under Branch and leaves Create available', async () => {
      answers.set('branch=a%20b', new ApiError(400, 'invalid develop worktree: "a b" is not a valid branch name'));
      await render(NewWorktreeDialog, props());
      await typeInto(input('nwd-branch'), 'a b');
      await rested();
      expect(document.querySelector('[data-testid="nwd-target-error"]')!.textContent).toBe("This isn't a valid branch name.");
      expect(input('nwd-branch').getAttribute('aria-invalid')).toBe('true');
      expect(submitButton().disabled).toBe(false);
    });

    it('typing in Branch clears the error line', async () => {
      await render(NewWorktreeDialog, props());
      await submit(form());
      expect(alertText()).toBe('Enter a branch.');
      await typeInto(input('nwd-branch'), 'x');
      expect(alertText()).toBeNull();
    });

    it('discards the answer of an earlier input: it is not shown for the later one', async () => {
      let release!: (v: unknown) => void;
      const slow = new Promise((r) => (release = r));
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/repos') return [REPO];
        if (path === '/api/sessions') return [];
        if (path === `${TARGET}branch=old`) return slow;
        if (path === `${TARGET}branch=new`) return { kind: 'branch', branch: 'new', ...base };
        throw new Error(`unexpected GET ${path}`);
      });
      await render(NewWorktreeDialog, props());
      await typeInto(input('nwd-branch'), 'old');
      await rested();
      await typeInto(input('nwd-branch'), 'new');
      await rested();
      expect(line()).toBe('Creates a worktree from the branch new');
      await act(async () => release({ kind: 'worktree', branch: 'old', worktree: { path: '/w/old', display_path: '~/w/old', session_id: null }, pull_request: null }));
      expect(line()).toBe('Creates a worktree from the branch new');
      expect(buttonLabels()).toEqual(['Create']);
    });

    it('clears the line as soon as the input changes, before the next answer', async () => {
      answers.set('branch=a', { kind: 'branch', branch: 'a', ...base });
      await render(NewWorktreeDialog, props());
      await typeInto(input('nwd-branch'), 'a');
      await rested();
      expect(line()).not.toBeNull();
      await typeInto(input('nwd-branch'), 'ab');
      expect(line()).toBeNull();
    });

    it('asks again for the new repository when the repository changes', async () => {
      const other = { ...REPO, id: 2, name: 'orca', display_path: '/o' };
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/repos') return [REPO, other];
        if (path === '/api/sessions') return [];
        if (path === '/api/repos/1/develop/target?branch=x') return { kind: 'branch', branch: 'x', ...base };
        if (path === '/api/repos/2/develop/target?branch=x') return { kind: 'remote_branch', branch: 'x', ...base };
        throw new Error(`unexpected GET ${path}`);
      });
      await render(NewWorktreeDialog, props());
      await typeInto(input('nwd-branch'), 'x');
      await rested();
      expect(line()).toBe('Creates a worktree from the branch x');
      const select = document.getElementById('nwd-repo') as HTMLSelectElement;
      await act(async () => {
        select.value = '2';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await rested();
      expect(line()).toBe('Creates a worktree from origin/x');
    });

    describe('a #<number>', () => {
      const pr = { number: 12, title: 'Fix login' };
      it('asks with ?pr=, shows the PR first, names the worktree from the head branch and sends pr_number and name', async () => {
        apiPost.mockResolvedValue({ id: 8, notes: [] });
        answers.set('pr=12', { kind: 'remote_branch', branch: 'noi/fix-login', worktree: null, pull_request: pr });
        await render(NewWorktreeDialog, props());
        await typeInto(input('nwd-branch'), '#12');
        await rested();
        expect(asked).toEqual(['pr=12']);
        expect(document.querySelector('[data-testid="nwd-pr"]')!.textContent).toBe('PR #12 Fix login — noi/fix-login');
        expect(line()).toBe('Creates a worktree from origin/noi/fix-login');
        expect(pathLine()).toBe('Created at ~/serpiff/workspaces/serpiff/noi-fix-login');
        expect(hasBase()).toBe(false);
        await submit(form());
        expect(apiPost).toHaveBeenCalledWith('/api/repos/1/develop', { pr_number: 12, name: 'noi-fix-login' });
      });

      it('a PR whose branch has a worktree: Open, only pr_number sent', async () => {
        apiPost.mockResolvedValue({ id: 3, notes: [] });
        answers.set('pr=12', { kind: 'worktree', branch: 'noi/fix-login', worktree: { path: '/w/f', display_path: '~/w/f', session_id: null }, pull_request: pr });
        await render(NewWorktreeDialog, props());
        await typeInto(input('nwd-branch'), '#12');
        await rested();
        expect(line()).toBe('⎇ Uses the existing worktree: ~/w/f');
        expect(buttonLabels()).toEqual(['Open']);
        await submit(form());
        expect(apiPost).toHaveBeenCalledWith('/api/repos/1/develop', { pr_number: 12 });
      });

      it.each([
        ['fork_pull_request', 400, 'from a fork'],
        ['pull_request_closed', 400, 'closed or merged'],
        ['pull_request_not_found', 404, 'No such pull request.'],
      ])('says why a PR is refused (%s) in the error line and disables Create', async (code, status, text) => {
        answers.set('pr=12', new ApiError(status, 'm', undefined, undefined, undefined, undefined, code));
        await render(NewWorktreeDialog, props());
        await typeInto(input('nwd-branch'), '#12');
        await rested();
        expect(document.querySelector('[data-testid="nwd-target-error"]')!.textContent).toContain(text);
        expect(submitButton().disabled).toBe(true);
        expect(hasBase()).toBe(false);
        expect(pathLine()).toBeNull();
      });

      it('a name changed by hand is sent with pr_number', async () => {
        apiPost.mockResolvedValue({ id: 8, notes: [] });
        answers.set('pr=12', { kind: 'remote_branch', branch: 'noi/fix-login', worktree: null, pull_request: pr });
        await render(NewWorktreeDialog, props());
        await typeInto(input('nwd-branch'), '#12');
        await rested();
        await click([...document.querySelectorAll('button')].find((b) => b.textContent === 'Change name')!);
        await typeInto(input('nwd-name'), 'login');
        await submit(form());
        expect(apiPost).toHaveBeenCalledWith('/api/repos/1/develop', { pr_number: 12, name: 'login' });
      });

      it('branch_exists names the PR\'s head branch, not #12', async () => {
        answers.set('pr=12', { kind: 'remote_branch', branch: 'noi/fix-login', worktree: null, pull_request: pr });
        await render(NewWorktreeDialog, props());
        await typeInto(input('nwd-branch'), '#12');
        await rested();
        apiPost.mockRejectedValueOnce(new ApiError(409, 'm', undefined, undefined, undefined, undefined, 'branch_exists'));
        await submit(form());
        expect(toastTexts().at(-1)).toBe("Couldn't create noi-fix-login: The branch noi/fix-login was created or taken by another worktree after the check.");
      });

      it('path_exists that changed after the check (the POST says it) is a toast with the server\'s display_path', async () => {
        answers.set('pr=12', { kind: 'remote_branch', branch: 'noi/fix-login', worktree: null, pull_request: pr });
        await render(NewWorktreeDialog, props());
        await typeInto(input('nwd-branch'), '#12');
        await rested();
        apiPost.mockRejectedValueOnce(
          new ApiError(409, 'path already exists: /home/u/serpiff/workspaces/serpiff/fix-login', undefined, undefined, undefined, undefined, 'path_exists', undefined, '~/serpiff/workspaces/serpiff/fix-login'),
        );
        await submit(form());
        expect(toastTexts().at(-1)).toBe("Couldn't create noi-fix-login: ~/serpiff/workspaces/serpiff/fix-login already exists.");
      });

      it('a 404 that is not the PR\'s (no code) says nothing and leaves Create available', async () => {
        answers.set('pr=12', new ApiError(404, 'repo not found'));
        await render(NewWorktreeDialog, props());
        await typeInto(input('nwd-branch'), '#12');
        await rested();
        expect(document.querySelector('[data-testid="nwd-target-error"]')).toBeNull();
        expect(submitButton().disabled).toBe(false);
      });

      it('submitted before the answer: waits for it in the dialog (busy), then sends pr_number with the real Name', async () => {
        const p = props();
        apiPost.mockResolvedValue({ id: 8, notes: [] });
        answers.set('pr=12', { kind: 'remote_branch', branch: 'noi/fix-login', worktree: null, pull_request: pr });
        await render(NewWorktreeDialog, p);
        await typeInto(input('nwd-branch'), '#12');
        // No 300ms has passed: Enter asks at once and nothing is sent until the answer is in.
        await submit(form());
        expect(asked).toEqual(['pr=12']);
        expect(apiPost).toHaveBeenCalledWith('/api/repos/1/develop', { pr_number: 12, name: 'noi-fix-login' });
        expect(p.onCreating).toHaveBeenCalledWith(expect.any(String), 'noi-fix-login', 1);
      });

      it('submitted before the answer of a PR the server refuses: the reason stays in the dialog, nothing is sent', async () => {
        const p = props();
        answers.set('pr=12', new ApiError(400, 'refused', undefined, undefined, undefined, undefined, 'fork_pull_request'));
        await render(NewWorktreeDialog, p);
        await typeInto(input('nwd-branch'), '#12');
        await submit(form());
        expect(alertText()).toContain('from a fork');
        expect(apiPost).not.toHaveBeenCalled();
        expect(p.onCreating).not.toHaveBeenCalled();
        expect(input('nwd-branch').value).toBe('#12');
      });

      it('`#abc` and `#` are branches', async () => {
        answers.set('branch=%23abc', { kind: 'new', branch: '#abc', ...base });
        await render(NewWorktreeDialog, props());
        await typeInto(input('nwd-branch'), '#abc');
        await rested();
        expect(asked).toEqual(['branch=%23abc']);
      });
    });

    it('words a 502 fetch_failed on submit', async () => {
      answers.set('branch=x', { kind: 'new', branch: 'x', ...base });
      await render(NewWorktreeDialog, props());
      await typeInto(input('nwd-branch'), 'x');
      apiPost.mockRejectedValueOnce(new ApiError(502, 'm', undefined, undefined, undefined, undefined, 'fetch_failed'));
      await submit(form());
      expect(toastTexts().at(-1)).toBe("Couldn't create x: Couldn't fetch the branch from origin. Check the network and try again.");
    });

    it('Enter right after typing: path_exists is said in the dialog, the input is kept, nothing is sent', async () => {
      const p = props();
      answers.set('branch=noi%2Fx', { kind: 'new', branch: 'noi/x', ...base, path_exists: true });
      await render(NewWorktreeDialog, p);
      await typeInto(input('nwd-branch'), 'noi/x');
      await submit(form());
      expect(alertText()).toBe('~/serpiff/workspaces/serpiff/noi-x already exists.');
      expect(input('nwd-name').value).toBe('noi-x');
      expect(apiPost).not.toHaveBeenCalled();
      expect(p.onCreating).not.toHaveBeenCalled();
      expect(input('nwd-branch').value).toBe('noi/x');
    });

    it('a branch the server calls malformed (400) is said in the dialog on Enter, for a branch as for a PR, and the input is kept', async () => {
      const p = props();
      answers.set('branch=foo..bar', new ApiError(400, 'invalid branch'));
      await render(NewWorktreeDialog, p);
      await typeInto(input('nwd-branch'), 'foo..bar');
      await submit(form());
      expect(alertText()).toBe("This isn't a valid branch name.");
      expect(apiPost).not.toHaveBeenCalled();
      expect(p.onCreating).not.toHaveBeenCalled();
      expect(input('nwd-branch').value).toBe('foo..bar');
    });

    it('Cancel stays available while the answer is awaited, and an answer arriving after the close sends and closes nothing', async () => {
      const p = props();
      let release!: (v: unknown) => void;
      const inner = apiGet.getMockImplementation()!;
      apiGet.mockImplementation((path) => (path.startsWith(TARGET) ? new Promise((r) => (release = r)) : inner(path)));
      await render(NewWorktreeDialog, p);
      await typeInto(input('nwd-branch'), 'noi/x');
      await submit(form());
      const cancel = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Cancel') as HTMLButtonElement;
      expect(submitButton().disabled).toBe(true);
      expect(cancel.disabled).toBe(false);
      await click(cancel);
      expect(p.onClose).toHaveBeenCalled();
      act(() => root.unmount());
      release({ kind: 'new', branch: 'noi/x', ...base });
      await wait(20);
      expect(apiPost).not.toHaveBeenCalled();
      expect(p.onCreating).not.toHaveBeenCalled();
      // `afterEach` unmounts again: render something so it has a root to unmount.
      root = createRoot(container);
    });

    it('Enter right after typing a worktree\'s branch goes the Open way (waits in the dialog)', async () => {
      const p = props();
      apiPost.mockResolvedValue({ id: 3, notes: [] });
      answers.set('branch=noi%2Fx', { kind: 'worktree', branch: 'noi/x', worktree: { path: '/w/x', display_path: '~/w/x', session_id: 3 }, pull_request: null });
      await render(NewWorktreeDialog, p);
      await typeInto(input('nwd-branch'), 'noi/x');
      await submit(form());
      expect(p.onCreated).toHaveBeenCalledWith({ id: 3, notes: [] });
      expect(p.onCreating).not.toHaveBeenCalled();
    });

    it('Enter while a hand-typed Name is not answered yet waits for the answer of that Name', async () => {
      const p = props();
      answers.set('branch=noi%2Fx', { kind: 'branch', branch: 'noi/x', ...base });
      answers.set('branch=noi%2Fx&name=login', { kind: 'branch', branch: 'noi/x', ...base, path_exists: true });
      await render(NewWorktreeDialog, p);
      await typeInto(input('nwd-branch'), 'noi/x');
      await rested();
      await click([...document.querySelectorAll('button')].find((b) => b.textContent === 'Change name')!);
      await typeInto(input('nwd-name'), 'login');
      await submit(form());
      expect(asked).toContain('branch=noi%2Fx&name=login');
      expect(alertText()).toBe('~/serpiff/workspaces/serpiff/login already exists.');
      expect(apiPost).not.toHaveBeenCalled();
    });

  });
});

describe('DeleteWorktreeDialog', () => {
  const row = (mode: 'develop' | 'external', ownsBranch = true): DevelopRow =>
    ({
      session: { id: 5, worktree_mode: mode, worktree_path: '/d/fix-login', develop_owns_branch: ownsBranch },
      name: 'fix-login',
      branch: 'noi/fix-login',
      claude: null,
    }) as unknown as DevelopRow;
  const buttons = () => [...document.querySelectorAll('button')].map((b) => b.textContent);
  const press = (label: string) => click([...document.querySelectorAll('button')].find((b) => b.textContent === label)!);

  // The removal check (§59 「削除を裏で進める」): answered per test; the default finds nothing.
  const CHECK = '/api/sessions/5/develop/removal-check';
  const answerCheck = (answer: unknown) => {
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path) => (path === CHECK ? (answer as never) : base(path)));
  };
  const deleteButton = (label = 'Delete') => [...document.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement;
  const toasts = () => useAppStore.getState().toasts.map((x) => x.text);

  beforeEach(() => {
    useAppStore.setState({ toasts: [], developSessionId: null });
    answerCheck({ blocker: null, message: null });
  });

  it('asks the removal check on opening, then deletes without force and closes at once', async () => {
    const onClose = vi.fn();
    apiDelete.mockReturnValue(new Promise(() => {}));
    await render(DeleteWorktreeDialog, { row: row('develop'), onClose });
    expect(apiGet).toHaveBeenCalledWith(CHECK);
    expect(document.body.textContent).toContain('Delete the worktree fix-login?');
    expect(buttons()).toContain('Delete');
    await press('Delete');
    expect(apiDelete).toHaveBeenCalledWith('/api/sessions/5?remove_worktree=1');
    // Closed without waiting for the answer.
    expect(onClose).toHaveBeenCalled();
  });

  it('cannot delete until the removal check answers', async () => {
    let answer: (v: unknown) => void = () => {};
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation((path) => (path === CHECK ? new Promise((r) => (answer = r)) : base(path)));
    await render(DeleteWorktreeDialog, { row: row('develop'), onClose: vi.fn() });
    expect(deleteButton().disabled).toBe(true);
    await press('Delete');
    expect(apiDelete).not.toHaveBeenCalled();
    await act(async () => {
      answer({ blocker: null, message: null });
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(deleteButton().disabled).toBe(false);
  });

  it('asks again every time it opens (nothing is kept)', async () => {
    await render(DeleteWorktreeDialog, { row: row('develop'), onClose: vi.fn() });
    act(() => root.render(createElement('div')));
    await render(DeleteWorktreeDialog, { row: row('develop'), onClose: vi.fn() });
    expect(apiGet.mock.calls.filter(([p]) => p === CHECK)).toHaveLength(2);
  });

  it('a failed check lets Delete be pressed (the DELETE checks again)', async () => {
    answerCheck(Promise.reject(new ApiError(500, 'boom')));
    apiDelete.mockResolvedValue(undefined);
    await render(DeleteWorktreeDialog, { row: row('develop'), onClose: vi.fn() });
    expect(deleteButton().disabled).toBe(false);
    expect(alertText()).toBeNull();
    await press('Delete');
    expect(apiDelete).toHaveBeenCalledWith('/api/sessions/5?remove_worktree=1');
  });

  it('says the branch stays when the worktree did not make it (the default branch)', async () => {
    await render(DeleteWorktreeDialog, { row: row('develop', false), onClose: vi.fn() });
    expect(document.body.textContent).toContain('Delete the worktree fix-login? Its folder is removed. The branch noi/fix-login is not deleted.');
    expect(document.body.textContent).not.toContain('if all its commits are pushed');
  });

  it('worktree_dirty from the check: the warning from the start, and Delete anyway sends ?force=1', async () => {
    answerCheck({ blocker: 'worktree_dirty', message: 'x' });
    const onClose = vi.fn();
    apiDelete.mockResolvedValue(undefined);
    await render(DeleteWorktreeDialog, { row: row('develop'), onClose });
    expect(alertText()).toBe('The worktree has uncommitted changes.');
    expect(buttons()).toContain('Delete anyway');
    expect(buttons()).not.toContain('Delete');
    await press('Delete anyway');
    expect(apiDelete).toHaveBeenLastCalledWith('/api/sessions/5?remove_worktree=1&force=1');
    expect(onClose).toHaveBeenCalled();
  });

  it('detached_commits from the check says what would be lost and also needs Delete anyway', async () => {
    answerCheck({ blocker: 'detached_commits', message: 'x' });
    await render(DeleteWorktreeDialog, { row: row('develop'), onClose: vi.fn() });
    expect(alertText()).toContain('detached HEAD');
    expect(buttons()).toContain('Delete anyway');
  });

  it('worktree_remove_refused from the check shows what git said and offers Delete anyway', async () => {
    answerCheck({ blocker: 'worktree_remove_refused', message: 'git refused: submodule' });
    await render(DeleteWorktreeDialog, { row: row('develop'), onClose: vi.fn() });
    expect(alertText()).toBe("Git wouldn't remove the worktree: git refused: submodule");
    expect(buttons()).toContain('Delete anyway');
  });

  it('worktree_locked from the check says to unlock it and offers no delete button', async () => {
    answerCheck({ blocker: 'worktree_locked', message: 'locked' });
    await render(DeleteWorktreeDialog, { row: row('develop'), onClose: vi.fn() });
    expect(alertText()).toBe('The worktree is locked. Unlock it with `git worktree unlock /d/fix-login`, then delete it.');
    expect(buttons()).not.toContain('Delete anyway');
    expect(buttons()).not.toContain('Delete');
  });

  // The result of the DELETE is handled by the mutation's own options, so it shows after the dialog is gone.
  describe('the result after the dialog has closed', () => {
    const deleteAndClose = async () => {
      const onClose = vi.fn(() => act(() => root.render(createElement('div'))));
      await render(DeleteWorktreeDialog, { row: row('develop'), onClose });
      await press('Delete');
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
    };

    it('409 worktree_dirty toasts that uncommitted changes appeared, the other 409s that the worktree changed', async () => {
      const dirty = "Didn't delete fix-login: uncommitted changes appeared just before the deletion. Check again from Delete.";
      const changed = "Didn't delete fix-login: the worktree changed just before the deletion. Check again from Delete.";
      for (const [code, text] of [
        ['worktree_dirty', dirty],
        ['detached_commits', changed],
        ['worktree_locked', changed],
      ]) {
        useAppStore.setState({ toasts: [] });
        apiDelete.mockRejectedValueOnce(new ApiError(409, 'x', undefined, undefined, undefined, undefined, code));
        await deleteAndClose();
        expect(toasts()).toEqual([text]);
        await act(async () => root.render(createElement('div')));
      }
    });

    it('409 worktree_remove_refused toasts git\'s message and that Delete anyway can be chosen from Delete', async () => {
      apiDelete.mockRejectedValueOnce(new ApiError(409, 'submodules', undefined, undefined, undefined, undefined, 'worktree_remove_refused'));
      await deleteAndClose();
      expect(toasts()).toEqual(["Didn't delete fix-login: git refused to remove it (submodules). Delete again to choose Delete anyway."]);
    });

    it('404 shows nothing', async () => {
      apiDelete.mockRejectedValueOnce(new ApiError(404, 'gone'));
      await deleteAndClose();
      expect(toasts()).toEqual([]);
    });

    it('another failure toasts the error', async () => {
      apiDelete.mockRejectedValueOnce(new ApiError(500, 'git failed'));
      await deleteAndClose();
      expect(toasts()).toEqual(["Couldn't delete the worktree (git failed)"]);
    });

    it('a failure reads the status and the list again; success shows the notes', async () => {
      const invalidate = vi.spyOn(client, 'invalidateQueries');
      apiDelete.mockRejectedValueOnce(new ApiError(500, 'git failed'));
      await deleteAndClose();
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['develop', 'status'] });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ['sessions', 'list'] });
      apiDelete.mockResolvedValueOnce({ notes: [{ code: 'kept_branch', branch: 'noi/fix-login' }] });
      useAppStore.setState({ toasts: [] });
      await deleteAndClose();
      expect(toasts()).toHaveLength(1);
    });
  });

  it('an adopted worktree says the folder and the branch stay', async () => {
    await render(DeleteWorktreeDialog, { row: row('external'), onClose: vi.fn() });
    expect(document.body.textContent).toContain('serpiff session of fix-login');
    expect(document.body.textContent).toContain('The folder and the branch stay on disk.');
  });
});

describe('MoveToDevelopDialog (§59 「Review のセッションを Develop へ移す」)', () => {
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
  const PR = { id: 5, kind: { type: 'pull_request', number: 123 }, title: 'Fix login redirect' };
  const props = (plan: Record<string, unknown> = {}, session: Record<string, unknown> = PR) => ({
    session,
    plan: { ...PLAN, ...plan },
    onClose: vi.fn(),
  });
  const buttonNamed = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === name)!;

  beforeEach(() => {
    useAppStore.setState({ appMode: 'review', developSessionId: null, toasts: [] });
  });

  it('shows the PR, the branch with its upstream, the path and the two notes', async () => {
    await render(MoveToDevelopDialog, props());
    const text = document.body.textContent ?? '';
    expect(text).toContain('PR #123');
    expect(text).toContain('Fix login redirect');
    expect(text).toContain('noi/fix-login (tracks origin/noi/fix-login)');
    expect(text).toContain('~/serpiff/workspaces/serpiff/noi-fix-login');
    expect(text).toContain('Claude chats and terminals of this session stop.');
    expect(text).toContain('Viewed marks, drafts, and comments are kept.');
  });

  it('shows a branch session by its branch', async () => {
    await render(MoveToDevelopDialog, props({ upstream: null }, { id: 5, kind: { type: 'local_branch', name: 'noi/fix-login' }, title: null }));
    expect(document.body.textContent).not.toContain('PR #');
    expect(document.body.textContent).not.toContain('tracks');
  });

  it('moves with the changed name, opens the session in Develop and toasts the notes', async () => {
    const p = props();
    apiPost.mockResolvedValue({ ...PR, develop: true, notes: [{ code: 'branch_diverged', branch: 'noi/fix-login' }] });
    await render(MoveToDevelopDialog, p);
    await click(buttonNamed('Change name'));
    await typeInto(input('nwd-name'), 'login');
    await submit(form());
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/5/develop', { name: 'login' });
    expect(useAppStore.getState().appMode).toBe('develop');
    expect(useAppStore.getState().developSessionId).toBe(5);
    expect(useAppStore.getState().toasts.map((x) => x.text)).toEqual([
      'The local noi/fix-login and origin/noi/fix-login have diverged, so the local one is used as it is.',
    ]);
    expect(p.onClose).toHaveBeenCalled();
  });

  it('a worktree that has the branch is used as it is: its path, no Change name, no name sent', async () => {
    apiPost.mockResolvedValue({ ...PR, develop: true, notes: [] });
    await render(
      MoveToDevelopDialog,
      props({ action: 'adopt', existing_worktree: '/o', existing_worktree_display: '~/other' }),
    );
    expect(document.body.textContent).toContain('~/other (already has this branch)');
    expect(buttonNamed('Change name')).toBeUndefined();
    await submit(form());
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/5/develop', {});
  });

  it('a refusal in the plan is said and the button is off', async () => {
    await render(
      MoveToDevelopDialog,
      props({ refusal: { code: 'worktree_dirty', message: 'dirty' } }),
    );
    expect(alertText()).toBe('The worktree has uncommitted changes. Commit or stash them first.');
    expect((buttonNamed('Move to Develop') as HTMLButtonElement).disabled).toBe(true);
    await submit(form());
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('path_exists opens Name; another refusal is said and the dialog stays', async () => {
    const p = props();
    await render(MoveToDevelopDialog, p);
    apiPost.mockRejectedValueOnce(new ApiError(409, 'exists', undefined, undefined, undefined, undefined, 'path_exists'));
    await submit(form());
    expect(alertText()).toBe('~/serpiff/workspaces/serpiff/noi-fix-login already exists.');
    expect(input('nwd-name').value).toBe('noi-fix-login');
    apiPost.mockRejectedValueOnce(new ApiError(409, 'dirty', undefined, undefined, undefined, undefined, 'head_moved'));
    await submit(form());
    expect(alertText()).toBe(
      'Commits were made or another branch was checked out in the worktree. Keep those commits on a branch, then try again.',
    );
    expect(p.onClose).not.toHaveBeenCalled();
    expect(useAppStore.getState().appMode).toBe('review');
  });

  it('checks the name before asking the server', async () => {
    await render(MoveToDevelopDialog, props());
    await click(buttonNamed('Change name'));
    await typeInto(input('nwd-name'), 'a b');
    await submit(form());
    expect(alertText()).toContain('Name can use letters');
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('names the slot of branch_in_slot from the answer\'s path, not from the message', async () => {
    const p = props({
      refusal: { code: 'branch_in_slot', message: 'the branch is in /a/slot', path: '/Users/me/slot', display_path: '~/slot' },
    });
    await render(MoveToDevelopDialog, p);
    expect(alertText()).toContain('(~/slot)');
    expect(alertText()).not.toContain('/a/slot');
  });

  it('says the server\'s message for a code it does not know', async () => {
    await render(MoveToDevelopDialog, props());
    apiPost.mockRejectedValueOnce(new ApiError(500, 'git exploded', undefined, undefined, undefined, undefined, 'something_new'));
    await submit(form());
    expect(alertText()).toBe("Couldn't move the session to Develop (git exploded)");
  });

  it('shows neither Branch nor Worktree when the branch is not known (a fork\'s PR), and Change name is off with a refusal', async () => {
    await render(
      MoveToDevelopDialog,
      props({ branch: null, upstream: null, default_name: '', refusal: { code: 'fork_pr', message: 'fork' } }),
    );
    expect(document.body.textContent).not.toContain('Branch');
    expect(document.body.textContent).not.toContain('Worktree');
    expect(alertText()).toBe("This pull request is from a fork, so it can't be moved to Develop yet.");
    await render(MoveToDevelopDialog, props({ refusal: { code: 'worktree_dirty', message: 'd' } }));
    expect((buttonNamed('Change name') as HTMLButtonElement).disabled).toBe(true);
  });

  it('a session_already_exists with the session\'s id offers to open that session', async () => {
    const p = props({ refusal: { code: 'session_already_exists', message: 'x', existing_session_id: 41 } });
    await render(MoveToDevelopDialog, p);
    await click(buttonNamed('Open that session'));
    expect(useAppStore.getState().appMode).toBe('develop');
    expect(useAppStore.getState().developSessionId).toBe(41);
    expect(p.onClose).toHaveBeenCalled();
  });

  it('also offers it for the 409 of the POST', async () => {
    await render(MoveToDevelopDialog, props());
    apiPost.mockRejectedValueOnce(new ApiError(409, 'x', 42, undefined, undefined, undefined, 'session_already_exists'));
    await submit(form());
    await click(buttonNamed('Open that session'));
    expect(useAppStore.getState().developSessionId).toBe(42);
  });

  it('warns that conversations at the old path are not listed', async () => {
    await render(MoveToDevelopDialog, props());
    expect(document.body.textContent).toContain("Claude conversations held at the old worktree path do not appear in the new worktree's list.");
  });

  it('branch_session_exists says the branch has a session and opens a Review session in the Review mode', async () => {
    const p = props({ refusal: { code: 'branch_session_exists', message: 'x', existing_session_id: 41 } });
    await render(MoveToDevelopDialog, p);
    expect(alertText()).toBe('The branch already has a session.');
    await click(buttonNamed('Open that session in Review'));
    expect(useAppStore.getState().appMode).toBe('review');
    expect(useAppStore.getState().selectedSessionId).toBe(41);
    expect(p.onClose).toHaveBeenCalled();
  });

  it('opens that branch session in the Develop mode when it is a Develop one', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [REPO];
      if (path === '/api/sessions') return [{ id: 41, develop: true }];
      throw new Error(`unexpected GET ${path}`);
    });
    await render(MoveToDevelopDialog, props({ refusal: { code: 'branch_session_exists', message: 'x', existing_session_id: 41 } }));
    await click(buttonNamed('Open that session'));
    expect(useAppStore.getState().appMode).toBe('develop');
    expect(useAppStore.getState().developSessionId).toBe(41);
  });

  it('with refusalOnly shows just the refusal and the button, not the facts or the notes', async () => {
    await render(
      MoveToDevelopDialog,
      { ...props({ refusal: { code: 'session_already_exists', message: 'x', existing_session_id: 41 } }), refusalOnly: true },
    );
    expect(alertText()).toBe('This worktree is already in the Develop list.');
    expect(document.body.textContent).not.toContain('PR #123');
    expect(document.body.textContent).not.toContain('Claude chats and terminals');
    expect(document.body.textContent).not.toContain('tracks');
    expect(buttonNamed('Open that session')).toBeDefined();
  });
});

