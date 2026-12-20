// @vitest-environment happy-dom
//
// The PR-number / Branch-name fields of `NewSessionForm` (Issue #494,
// docs/design.md §1 「ピッカーの開き方」): buttons that open the picker
// dialogs on an operation — never on focus.

import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { reviewRequestCreateKey } from '../../api/queries';
import { NewSessionForm } from './NewSessionForm';

const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const onCreated = vi.fn();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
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
  display_path: '/r',
  default_base_ref: 'origin/main',
  default_base_ref_source: 'origin_head',
};

let container: HTMLDivElement;
let root: Root;
let repos: unknown[];
let client: QueryClient;
let branches: unknown[];
let branchPull: (path: string) => Promise<unknown>;
let pullSections: unknown;

const WORKTREES = [
  { path: '/w/main', display_path: '~/w/main', branch: 'main', head_sha: 'a'.repeat(40) },
];

beforeEach(() => {
  repos = [REPO];
  branches = [];
  onCreated.mockReset();
  branchPull = async () => ({ pull_request: null });
  pullSections = { review_requested: [], review_requested_total: 0, yours: [], yours_total: 0, assigned: [], assigned_total: 0 };
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  apiGet.mockReset();
  apiPost.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/repos') return repos;
    if (path === '/api/repos/1/pulls') {
      return pullSections;
    }
    if (path === '/api/repos/1/branches') return { branches, total: branches.length };
    if (path === '/api/repos/1/worktrees') return WORKTREES;
    if (path.startsWith('/api/repos/1/branch-pull?')) return branchPull(path);
    if (/^\/api\/repos\/1\/pulls\/\d+$/.test(path)) throw new Error('not found');
    throw new Error(`unexpected GET ${path}`);
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  focusManager.setFocused(undefined);
  act(() => root.unmount());
  container.remove();
});

async function mount() {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(NewSessionForm, { onCreated, onCancel: vi.fn() }),
      ),
    );
  });
  // The repos list arrives a tick later; the fields stay disabled until then.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5));
  });
}

const prField = () => container.querySelector('#nsf-pr-number') as HTMLButtonElement;
const dialog = () => document.querySelector('[role="dialog"]');
const dialogInput = () => document.querySelector('[role="dialog"] input') as HTMLInputElement | null;

async function keyDown(el: Element, init: KeyboardEventInit) {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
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

async function flushTimers() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5));
  });
}

describe('same-name repositories', () => {
  it('adds the path tail to the option text and the full path as its title', async () => {
    repos = [
      { ...REPO, display_path: '~/dev/repo/serpiff' },
      { ...REPO, id: 2, path: '/r2', display_path: '~/dev/work/serpiff' },
    ];
    await mount();
    const options = [...container.querySelectorAll('option[title]')] as HTMLOptionElement[];
    expect(options.map((o) => o.textContent)).toEqual(['noi/serpiff \u00B7 repo/serpiff', 'noi/serpiff \u00B7 work/serpiff']);
    expect(options.map((o) => o.title)).toEqual(['~/dev/repo/serpiff', '~/dev/work/serpiff']);
  });
});

describe('Base ref field', () => {
  const baseRefInput = () => container.querySelector('#nsf-base-ref') as HTMLInputElement;
  const hint = () => baseRefInput().parentElement!.querySelector('span')!;

  async function chooseBranchTarget() {
    const target = container.querySelector('#nsf-target') as HTMLSelectElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(target, 'local_branch');
      target.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  it('shows origin/HEAD\'s branch as the placeholder and hint, leaving the value empty', async () => {
    repos = [{ ...REPO, default_base_ref: 'origin/develop', default_base_ref_source: 'origin_head' }];
    await mount();
    await chooseBranchTarget();
    expect(baseRefInput().placeholder).toBe('origin/develop');
    expect(baseRefInput().value).toBe('');
    expect(hint().textContent).toBe("Leave empty to diff against origin/develop (origin's default branch).");
  });

  it('explains how to set origin/HEAD when falling back', async () => {
    repos = [{ ...REPO, default_base_ref: 'origin/main', default_base_ref_source: 'fallback' }];
    await mount();
    await chooseBranchTarget();
    expect(baseRefInput().placeholder).toBe('origin/main');
    expect(baseRefInput().value).toBe('');
    expect(hint().textContent).toBe(
      "Leave empty to diff against origin/main (origin/HEAD is not set or is stale; run git remote set-head origin --auto to use origin's default branch).",
    );
    expect(hint().querySelector('code')!.textContent).toBe('git remote set-head origin --auto');
  });

  it('gives no set-head advice for a repository whose clone is missing', async () => {
    repos = [{ ...REPO, clone_missing: true, default_base_ref: 'origin/main', default_base_ref_source: 'fallback' }];
    await mount();
    await chooseBranchTarget();
    expect(hint().textContent).toBe('Leave empty to diff against origin/main.');
  });

  it('follows the selected repository', async () => {
    repos = [
      { ...REPO, default_base_ref: 'origin/develop', default_base_ref_source: 'origin_head' },
      { ...REPO, id: 2, path: '/r2', display_path: '/r2', default_base_ref: 'origin/main', default_base_ref_source: 'fallback' },
    ];
    await mount();
    await chooseBranchTarget();
    expect(baseRefInput().placeholder).toBe('origin/develop');
    const select = container.querySelector('#nsf-repo') as HTMLSelectElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, '2');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(baseRefInput().placeholder).toBe('origin/main');
    expect(hint().textContent).toContain('origin/HEAD is not set or is stale');
  });

  it('does not send base_ref when left empty, and sends it when typed', async () => {
    apiPost.mockResolvedValue({ id: 5 });
    await mount();
    await chooseBranchTarget();
    const submit = async () => {
      await act(async () => {
        container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
    };
    await click(container.querySelector('#nsf-branch-name')!);
    await typeInto(document.querySelector('[role="dialog"] input') as HTMLInputElement, 'feature');
    await act(async () => {
      document.querySelector('[role="dialog"] form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await submit();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(apiPost.mock.calls[0][0]).toBe('/api/sessions');
    expect((apiPost.mock.calls[0][1] as { base_ref?: string }).base_ref).toBeUndefined();

    await typeInto(baseRefInput(), 'origin/release');
    await submit();
    expect((apiPost.mock.calls[1][1] as { base_ref?: string }).base_ref).toBe('origin/release');
  });
});

describe('Worktree hint', () => {
  it('explains the managed worktree only while managed is chosen', async () => {
    const hint = "Checked out in a worktree serpiff reuses across this repository's sessions.";
    await mount();
    expect(container.textContent).toContain(hint);
    await selectValue(worktreeMode(), 'external');
    expect(container.textContent).not.toContain(hint);
    await selectValue(worktreeMode(), 'managed');
    expect(container.textContent).toContain(hint);
  });
});

describe('PR number field', () => {
  it('shows the placeholder, and is a popup button named by its label', async () => {
    await mount();
    expect(prField().tagName).toBe('BUTTON');
    expect(prField().textContent).toBe('Choose a pull request…');
    expect(prField().getAttribute('aria-haspopup')).toBe('dialog');
    expect(prField().getAttribute('aria-labelledby')).toBe('nsf-pr-number-label nsf-pr-number');
  });

  it('does not open on focus', async () => {
    await mount();
    await act(async () => prField().focus());
    expect(dialog()).toBeNull();
  });

  it('opens on click, with the input focused and the current value selected', async () => {
    await mount();
    await click(prField());
    const input = dialogInput()!;
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('');
  });

  it('opens on a printable character, which becomes the input value (cursor after it)', async () => {
    await mount();
    await keyDown(prField(), { key: '4' });
    const input = dialogInput()!;
    expect(input.value).toBe('4');
    expect(input.selectionStart).toBe(1);
    expect(input.selectionEnd).toBe(1);
    expect(document.activeElement).toBe(input);
  });

  it.each([
    ['Ctrl', { key: 'a', ctrlKey: true }],
    ['Meta', { key: 'a', metaKey: true }],
    ['Alt', { key: 'a', altKey: true }],
    ['a non-printable key', { key: 'Tab' }],
    ['IME composition', { key: 'a', isComposing: true }],
  ])('does not open on %s', async (_, init) => {
    await mount();
    await keyDown(prField(), init);
    expect(dialog()).toBeNull();
  });

  const createButton = () =>
    container.querySelector('form button[type="submit"]') as HTMLButtonElement;

  it('confirms with Enter, writes the number, moves focus to Create and does not reopen', async () => {
    await mount();
    await keyDown(prField(), { key: '4' });
    await typeInto(dialogInput()!, '42');
    await submitDialog();
    expect(dialog()).toBeNull();
    expect(prField().textContent).toBe('#42');
    await flushTimers();
    expect(document.activeElement).toBe(createButton());
    expect(dialog()).toBeNull();
  });

  it('moves focus to Create when a row is clicked', async () => {
    pullSections = {
      review_requested: [
        {
          number: 7,
          title: 'Title 7',
          draft: false,
          updated_at: '2026-10-01T00:00:00Z',
          author: { login: 'mika-dev', avatar_url: '' },
          session_id: null,
          state: 'open',
          labels: [],
          labels_total: 0,
          review_decision: null,
        },
      ],
      review_requested_total: 1,
      yours: [],
      yours_total: 0,
      assigned: [],
      assigned_total: 0,
    };
    await mount();
    await click(prField());
    await flushTimers();
    await click(document.querySelector('[role="dialog"] [data-testid="pr-list"] button')!);
    expect(dialog()).toBeNull();
    expect(prField().textContent).toBe('#7');
    await flushTimers();
    expect(document.activeElement).toBe(createButton());
  });

  it('moves focus to Create when the same number is confirmed again', async () => {
    await mount();
    await keyDown(prField(), { key: '7' });
    await submitDialog();
    await flushTimers();
    await click(prField());
    await submitDialog();
    await flushTimers();
    expect(prField().textContent).toBe('#7');
    expect(document.activeElement).toBe(createButton());
  });

  it('returns focus to the field when confirmed empty', async () => {
    await mount();
    await click(prField());
    await submitDialog();
    expect(dialog()).toBeNull();
    await flushTimers();
    expect(document.activeElement).toBe(prField());
  });

  it('returns focus to the field instead when Create is disabled (another creation is running)', async () => {
    await mount();
    let resolve!: (v: unknown) => void;
    const pending = client
      .getMutationCache()
      .build(client, {
        mutationKey: reviewRequestCreateKey(1, 9),
        mutationFn: () => new Promise((r) => (resolve = r)),
      })
      .execute(undefined);
    await flushTimers();
    expect(createButton().disabled).toBe(true);
    await keyDown(prField(), { key: '4' });
    await submitDialog();
    await flushTimers();
    expect(document.activeElement).toBe(prField());
    resolve(undefined);
    await act(async () => {
      await pending;
    });
  });

  it('returns focus to the field instead when Create is disabled by this form\'s own creation', async () => {
    apiPost.mockReturnValue(new Promise(() => {}));
    await mount();
    await keyDown(prField(), { key: '4' });
    await submitDialog();
    await flushTimers();
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushTimers();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(createButton().disabled).toBe(true);
    await click(prField());
    await typeInto(dialogInput()!, '5');
    await submitDialog();
    await flushTimers();
    expect(prField().textContent).toBe('#5');
    expect(document.activeElement).toBe(prField());
  });

  it('searches instead of confirming for something that is not a positive integer, and confirms an empty input', async () => {
    await mount();
    await keyDown(prField(), { key: 'x' });
    const ok = () => document.querySelector('[role="dialog"] button[type="submit"]') as HTMLButtonElement;
    expect(ok().disabled).toBe(false);
    const submit = async () => {
      await act(async () => {
        dialogInput()!.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
    };
    await typeInto(dialogInput()!, '0');
    await submit();
    // A search (docs/design.md §1 「PR の検索」), not a number: the dialog stays and the field is untouched.
    expect(dialog()).not.toBeNull();
    expect(prField().textContent).not.toContain('0');
    await typeInto(dialogInput()!, '#12');
    expect(ok().disabled).toBe(false);
    await typeInto(dialogInput()!, '');
    expect(ok().disabled).toBe(false);
  });

  it('empties the field when confirmed empty', async () => {
    await mount();
    await keyDown(prField(), { key: '7' });
    await act(async () => {
      dialogInput()!.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(prField().textContent).toBe('#7');
    await click(prField());
    expect(dialogInput()!.value).toBe('7');
    await typeInto(dialogInput()!, '');
    await act(async () => {
      dialogInput()!.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(prField().textContent).toBe('Choose a pull request…');
  });

  it('is disabled without a repository', async () => {
    repos = [];
    await mount();
    expect(prField().disabled).toBe(true);
  });
});

const branchField = () => container.querySelector('#nsf-branch-name') as HTMLButtonElement;
const worktreeMode = () => container.querySelector('#nsf-worktree-mode') as HTMLSelectElement;

async function submitDialog() {
  await act(async () => {
    dialogInput()!.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

async function selectValue(select: HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('PR number field: more', () => {
  it('does not leak a typed character to the app-level key shortcuts', async () => {
    await mount();
    const onWindowKey = vi.fn();
    window.addEventListener('keydown', onWindowKey);
    try {
      await keyDown(prField(), { key: 'v' });
      expect(onWindowKey).not.toHaveBeenCalled();
      expect(dialog()).not.toBeNull();
    } finally {
      window.removeEventListener('keydown', onWindowKey);
    }
  });

  it('selects the whole current value when reopened by click', async () => {
    await mount();
    await keyDown(prField(), { key: '4' });
    await typeInto(dialogInput()!, '421');
    await submitDialog();
    await click(prField());
    const input = dialogInput()!;
    expect(input.value).toBe('421');
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(3);
  });

  it('puts focus back on the field when closed with Escape', async () => {
    await mount();
    await click(prField());
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(dialog()).toBeNull();
    await flushTimers();
    expect(document.activeElement).toBe(prField());
  });
});

describe('Branch name field', () => {
  async function mountBranch() {
    await mount();
    await selectValue(container.querySelector('#nsf-target') as HTMLSelectElement, 'local_branch');
  }

  it('keeps the picker open when Escape cancels an IME conversion', async () => {
    await mountBranch();
    await click(branchField());
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
    });
    expect(dialog()).not.toBeNull();
  });

  it('shows the placeholder and opens on a typed character', async () => {
    await mountBranch();
    expect(branchField().textContent).toBe('Choose a branch…');
    await keyDown(branchField(), { key: 'm' });
    expect(dialogInput()!.value).toBe('m');
  });

  it('invalidates the worktree list when it opens', async () => {
    await mountBranch();
    const spy = vi.spyOn(client, 'invalidateQueries');
    await click(branchField());
    expect(spy).toHaveBeenCalledWith({ queryKey: ['repoWorktrees', 1] });
  });

  it('confirming a name applies the Worktree default; the same name again keeps a hand change', async () => {
    await mountBranch();
    await keyDown(branchField(), { key: 'm' });
    await typeInto(dialogInput()!, ' main ');
    await submitDialog();
    expect(branchField().textContent).toBe('main');
    expect(worktreeMode().value).toBe('external');

    await selectValue(worktreeMode(), 'managed');
    await click(branchField());
    expect(dialogInput()!.value).toBe('main');
    await submitDialog();
    expect(dialog()).toBeNull();
    expect(worktreeMode().value).toBe('managed');
    await flushTimers();
    expect(document.activeElement).toBe(branchField());

    // A different name, then back to this one, is a choice: the default applies again.
    await click(branchField());
    await typeInto(dialogInput()!, 'other');
    await submitDialog();
    await click(branchField());
    await typeInto(dialogInput()!, 'main');
    await submitDialog();
    expect(worktreeMode().value).toBe('external');
  });

  it('empties the field when confirmed empty', async () => {
    await mountBranch();
    await keyDown(branchField(), { key: 'm' });
    await submitDialog();
    await click(branchField());
    await typeInto(dialogInput()!, '');
    await submitDialog();
    expect(branchField().textContent).toBe('Choose a branch…');
  });
});

const gets = (re: RegExp) => apiGet.mock.calls.filter(([p]) => re.test(p));

describe('PR lookups', () => {
  it('looks the confirmed number up under the field at once', async () => {
    await mount();
    await keyDown(prField(), { key: '4' });
    await typeInto(dialogInput()!, '42');
    await submitDialog();
    expect(gets(/\/pulls\/42$/).length).toBeGreaterThan(0);
  });

  it('waits for the debounce before looking up the character that opened the dialog', async () => {
    await mount();
    vi.useFakeTimers();
    try {
      await keyDown(prField(), { key: '4' });
      expect(gets(/\/pulls\/4$/)).toHaveLength(0);
      expect(dialog()!.textContent).toContain('Looking up PR…');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(450);
      });
      expect(gets(/\/pulls\/4$/).length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Branch picker rows', () => {
  it('re-applies the Worktree default for a row with the same name', async () => {
    branches = [
      {
        name: 'main',
        head_sha: 'a'.repeat(40),
        committed_at: '2026-10-01T09:00:00Z',
        subject: 'Work',
        worktree: null,
        session_id: null,
      },
    ];
    await mount();
    await selectValue(container.querySelector('#nsf-target') as HTMLSelectElement, 'local_branch');
    await keyDown(branchField(), { key: 'm' });
    await typeInto(dialogInput()!, 'main');
    await submitDialog();
    await selectValue(worktreeMode(), 'managed');
    await click(branchField());
    await flushTimers();
    const row = [...document.querySelectorAll('[role="dialog"] button')].find((b) =>
      b.getAttribute('aria-label')?.startsWith('Use branch main'),
    )!;
    await click(row);
    expect(worktreeMode().value).toBe('external');
  });
});

describe('Open PR hint for the branch (Issue #461)', () => {
  const PR = { number: 45, title: 'Add callers view', session_id: null as number | null };
  const hint = () => container.querySelector('#nsf-branch-name')?.parentElement?.textContent ?? '';
  const button = (name: string) =>
    [...container.querySelectorAll('button')].find((b) => b.textContent === name);

  async function pickBranch(name: string) {
    await click(branchField());
    await typeInto(dialogInput()!, name);
    await submitDialog();
    await flushTimers();
  }

  async function mountBranch() {
    await mount();
    await selectValue(container.querySelector('#nsf-target') as HTMLSelectElement, 'local_branch');
  }

  it('Use PR switches Target to Pull request with the number, and Worktree back to Managed', async () => {
    branchPull = async () => ({ pull_request: PR });
    await mountBranch();
    await pickBranch('main');
    expect(worktreeMode().value).toBe('external');
    expect(hint()).toContain('PR #45 is open for this branch: Add callers view');
    expect(button('Open that session')).toBeUndefined();
    await click(button('Use PR')!);
    expect((container.querySelector('#nsf-target') as HTMLSelectElement).value).toBe('pull_request');
    expect(prField().textContent).toBe('#45');
    expect(worktreeMode().value).toBe('managed');
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('offers the existing session instead of Use PR', async () => {
    branchPull = async () => ({ pull_request: { ...PR, session_id: 7 } });
    await mountBranch();
    await pickBranch('feature/callers');
    expect(hint()).toContain('PR #45 already has a session');
    expect(button('Use PR')).toBeUndefined();
    await click(button('Open that session')!);
    expect(onCreated).toHaveBeenCalledWith(7);
  });

  it('shows nothing without a PR or when the request fails', async () => {
    await mountBranch();
    await pickBranch('feature/callers');
    expect(button('Use PR')).toBeUndefined();
    expect(hint()).not.toContain('PR #');

    branchPull = async () => {
      throw new Error('bad gateway');
    };
    await pickBranch('feature/other');
    expect(button('Use PR')).toBeUndefined();
    expect(hint()).not.toContain('PR #');
  });

  it('asks once per branch name, not on re-renders or other operations', async () => {
    branchPull = async () => ({ pull_request: PR });
    await mountBranch();
    await pickBranch('feature/callers');
    expect(gets(/branch-pull/)).toHaveLength(1);
    expect(gets(/branch-pull/)[0]![0]).toBe('/api/repos/1/branch-pull?branch=feature%2Fcallers');
    await selectValue(worktreeMode(), 'managed');
    await flushTimers();
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    expect(gets(/branch-pull/)).toHaveLength(1);

    await pickBranch('feature/other');
    expect(gets(/branch-pull/)).toHaveLength(2);
    expect(gets(/branch-pull/)[1]![0]).toBe('/api/repos/1/branch-pull?branch=feature%2Fother');
  });

  it('asks again when the form is reopened, and when going back to a branch (A -> B -> A)', async () => {
    branchPull = async () => ({ pull_request: PR });
    await mountBranch();
    await pickBranch('feature/callers');
    expect(gets(/branch-pull/)).toHaveLength(1);
    await pickBranch('feature/other');
    await pickBranch('feature/callers');
    expect(gets(/branch-pull/)).toHaveLength(3);

    act(() => root.unmount());
    root = createRoot(container);
    await mountBranch();
    await pickBranch('feature/callers');
    expect(gets(/branch-pull/)).toHaveLength(4);
  });

  it('does not ask for a Pull request target or an empty branch', async () => {
    await mountBranch();
    expect(gets(/branch-pull/)).toHaveLength(0);
  });
});

describe('creation elsewhere (Issue #784)', () => {
  it('disables Create with a note while another session is being created, and re-enables it after', async () => {
    await mount();
    const create = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Create') as HTMLButtonElement;
    expect(create().disabled).toBe(false);
    expect(container.textContent).not.toContain('Another session is being created');
    let resolve!: (v: unknown) => void;
    const pending = client
      .getMutationCache()
      .build(client, {
        mutationKey: reviewRequestCreateKey(1, 9),
        mutationFn: () => new Promise((r) => (resolve = r)),
      })
      .execute(undefined);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(create().disabled).toBe(true);
    expect(container.textContent).toContain('Another session is being created…');
    // Not the "own" state: Cancel stays enabled.
    const cancel = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Cancel') as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    resolve(undefined);
    await act(async () => {
      await pending;
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(create().disabled).toBe(false);
    expect(container.textContent).not.toContain('Another session is being created');
  });

  /** Fills in a branch session and submits the form. */
  async function submitBranchSession() {
    const target = container.querySelector('#nsf-target') as HTMLSelectElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(target, 'local_branch');
      target.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click(container.querySelector('#nsf-branch-name')!);
    await typeInto(document.querySelector('[role="dialog"] input') as HTMLInputElement, 'feature');
    await act(async () => {
      document.querySelector('[role="dialog"] form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
  }

  it('counts its own creation under the shared prefix, without the "another" note', async () => {
    apiPost.mockReturnValue(new Promise(() => {}));
    await mount();
    await submitBranchSession();
    expect(apiPost).toHaveBeenCalledTimes(1);
    expect(client.isMutating({ mutationKey: ['sessionCreate'] })).toBe(1);
    expect(container.textContent).not.toContain('Another session is being created');
    expect(container.textContent).toContain('Creating…');
  });

  it('ignores a submit that gets past the disabled Create while a creation from elsewhere runs', async () => {
    await mount();
    void client
      .getMutationCache()
      .build(client, { mutationKey: reviewRequestCreateKey(1, 9), mutationFn: () => new Promise(() => {}) })
      .execute(undefined);
    await submitBranchSession();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('points Create at the note with aria-describedby only while it is shown', async () => {
    await mount();
    const create = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Create') as HTMLButtonElement;
    expect(create().getAttribute('aria-describedby')).toBeNull();
    void client
      .getMutationCache()
      .build(client, { mutationKey: reviewRequestCreateKey(1, 9), mutationFn: () => new Promise(() => {}) })
      .execute(undefined);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
    const id = create().getAttribute('aria-describedby')!;
    expect(container.querySelector(`#${id}`)!.textContent).toBe('Another session is being created…');
  });
});
