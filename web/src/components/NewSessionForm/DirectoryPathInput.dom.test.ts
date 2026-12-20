// @vitest-environment happy-dom
//
// The `Browse…` button on the two path fields (docs/design.md §17 「IPC」):
// `NewRepositoryDialog`'s and `NewSessionForm`'s Existing path. `lib/tauri.ts`
// is mocked; `apiGet` returns no repos unless a test says otherwise, and
// `apiPost` is there to prove Browse never submits the form.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import type { GitToplevel, PullRequestPickerResponse } from '../../api/types';
import { DirectoryPathInput } from './DirectoryPathInput';
import type { PickedOutcome } from './DirectoryPathInput';
import { NewRepositoryDialog } from './NewRepositoryDialog';
import { NewSessionForm } from './NewSessionForm';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const toplevel = vi.fn<(path: string) => Promise<GitToplevel>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
  getGitToplevel: (path: string) => toplevel(path),
}));

const canPickDirectory = vi.fn<() => boolean>();
const pickDirectory = vi.fn<(defaultPath?: string) => Promise<string | null>>();
vi.mock('../../lib/tauri', () => ({
  canPickDirectory: () => canPickDirectory(),
  pickDirectory: (defaultPath?: string) => pickDirectory(defaultPath),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const onAdded = vi.fn<(repoId: number) => void>();

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  canPickDirectory.mockReset();
  pickDirectory.mockReset();
  apiGet.mockReset();
  apiGet.mockResolvedValue([]);
  apiPost.mockReset();
  toplevel.mockReset();
  toplevel.mockImplementation(async (path) => ({ toplevel: path, is_toplevel: true }));
  onAdded.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(element: ReactElement) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: new QueryClient() }, element));
  });
}

function browse(): HTMLButtonElement | null {
  const buttons = [...container.querySelectorAll('button')];
  return buttons.find((b) => b.textContent === 'Browse…') ?? null;
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function selectExternalWorktree() {
  const select = container.querySelector('#nsf-worktree-mode') as HTMLSelectElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(
      select,
      'external',
    );
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

const externalInput = () =>
  container.querySelector('[aria-label="External worktree path"]') as HTMLInputElement;

const forms = [
  {
    name: 'NewRepositoryDialog',
    mount: () => render(createElement(NewRepositoryDialog, { onClose: vi.fn(), onAdded })),
    input: () => container.querySelector('#nrd-path') as HTMLInputElement,
  },
  {
    name: 'NewSessionForm (Existing path)',
    mount: async () => {
      await render(createElement(NewSessionForm, { onCreated: vi.fn(), onCancel: vi.fn() }));
      await selectExternalWorktree();
    },
    input: externalInput,
  },
];

describe.each(forms)('$name', ({ mount, input }) => {
  it('has no Browse button in a browser', async () => {
    canPickDirectory.mockReturnValue(false);
    await mount();
    expect(input()).not.toBeNull();
    expect(browse()).toBeNull();
  });

  it('puts the picked path in the field and focuses it', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue('/picked/dir');
    await mount();
    await click(browse()!);
    expect(pickDirectory).toHaveBeenCalledWith(undefined);
    expect(input().value).toBe('/picked/dir');
    expect(document.activeElement).toBe(input());
  });

  it('opens at the path already typed', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue('/picked/dir');
    await mount();
    await type(input(), ' /typed/here ');
    await click(browse()!);
    expect(pickDirectory).toHaveBeenCalledWith('/typed/here');
  });

  it('leaves the field alone when cancelled, and keeps focus on it', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue(null);
    await mount();
    await type(input(), '/typed/here');
    await click(browse()!);
    expect(input().value).toBe('/typed/here');
    expect(document.activeElement).toBe(input());
  });

  it('disables the button while the chooser is open', async () => {
    canPickDirectory.mockReturnValue(true);
    let finish: (v: string | null) => void = () => {};
    pickDirectory.mockReturnValue(new Promise((r) => (finish = r)));
    await mount();
    await click(browse()!);
    expect(browse()!.disabled).toBe(true);
    await act(async () => finish(null));
    expect(browse()!.disabled).toBe(false);
  });

  it('shows a string rejection (what Tauri invoke gives) in the error line', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockRejectedValue('dialog.open not allowed');
    await mount();
    await click(browse()!);
    expect(container.textContent).toContain('dialog.open not allowed');
  });

  it('shows an Error rejection by its message', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockRejectedValue(new Error('plugin missing'));
    await mount();
    await click(browse()!);
    expect(container.textContent).toContain('plugin missing');
  });

  it('clears the previous error when the next Browse starts', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockRejectedValueOnce('first failure');
    await mount();
    await click(browse()!);
    expect(container.textContent).toContain('first failure');
    pickDirectory.mockResolvedValueOnce('/picked/dir');
    await click(browse()!);
    expect(container.textContent).not.toContain('first failure');
  });

  it('does not submit the form', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue('/picked/dir');
    await mount();
    await click(browse()!);
    expect(apiPost).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
  });

  it('survives being unmounted while the chooser is open', async () => {
    canPickDirectory.mockReturnValue(true);
    let finish: (v: string | null) => void = () => {};
    pickDirectory.mockReturnValue(new Promise((r) => (finish = r)));
    await mount();
    await click(browse()!);
    await act(async () => root.render(null));
    // Settling after the unmount must neither throw nor log an error.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => finish('/picked/dir'));
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe('NewSessionForm: a picker error after a 409', () => {
  it('drops the stale Open session button', async () => {
    canPickDirectory.mockReturnValue(true);
    const repo = {
      id: 1,
      path: '/repos/1',
      owner: 'acme',
      name: 'alpha',
      worktree_root: null,
      created_at: '2024-01-01T00:00:00.000Z',
      effective_worktree_root: '/worktrees',
      display_path: '/repos/1',
    };
    // The PR picker (`GET /api/repos/{id}/pulls`) opens with the form and must get the real shape of an
    // answer: a bare `[]` resolving while it is open would break its sections.
    const emptyPicker: PullRequestPickerResponse = {
      review_requested: [],
      review_requested_total: 0,
      yours: [],
      yours_total: 0,
      assigned: [],
      assigned_total: 0,
    };
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos') return [repo];
      if (/^\/api\/repos\/\d+\/pulls$/.test(path)) return emptyPicker;
      return [];
    });
    apiPost.mockRejectedValue(new ApiError(409, 'Session already exists', 7));
    await render(createElement(NewSessionForm, { onCreated: vi.fn(), onCancel: vi.fn() }));
    await selectExternalWorktree();
    // The PR number is entered through the picker dialog (a typed character
    // opens it, Enter confirms).
    await act(async () => {
      container
        .querySelector('#nsf-pr-number')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: '5', bubbles: true, cancelable: true }));
    });
    await act(async () => {
      container
        .querySelector('[role="dialog"] form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await type(externalInput(), '/some/worktree');
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true }));
    });
    await vi.waitFor(() => expect(container.textContent).toContain('Open session #7'));

    pickDirectory.mockRejectedValue('picker failed');
    await click(browse()!);
    expect(container.textContent).toContain('picker failed');
    expect(container.textContent).not.toContain('Open session #7');
  });
});

describe('NewRepositoryDialog: checking a picked directory', () => {
  const dialog = forms[0]!;

  it('snaps a subdirectory to the top level', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue('/repo/sub');
    toplevel.mockResolvedValue({ toplevel: '/repo', is_toplevel: false });
    await dialog.mount();
    await click(browse()!);
    expect(toplevel).toHaveBeenCalledWith('/repo/sub');
    expect(dialog.input().value).toBe('/repo');
  });

  it('keeps a top level as picked', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue('/repo');
    await dialog.mount();
    await click(browse()!);
    expect(dialog.input().value).toBe('/repo');
    expect(container.textContent).not.toContain('not inside');
  });

  it('reports a non-repository and keeps the path', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue('/plain');
    toplevel.mockResolvedValue({ toplevel: null, is_toplevel: false });
    await dialog.mount();
    await click(browse()!);
    expect(dialog.input().value).toBe('/plain');
    expect(container.textContent).toContain('/plain is not inside a git repository.');
  });

  it('reports a failed check and keeps the path', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue('/repo/sub');
    toplevel.mockRejectedValue(new Error('git is not installed'));
    await dialog.mount();
    await click(browse()!);
    expect(dialog.input().value).toBe('/repo/sub');
    expect(container.textContent).toContain('git is not installed');
  });

  it('keeps Browse disabled while checking', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue('/repo');
    let finish: (v: GitToplevel) => void = () => {};
    toplevel.mockReturnValue(new Promise((r) => (finish = r)));
    await dialog.mount();
    await click(browse()!);
    expect(browse()!.disabled).toBe(true);
    await act(async () => finish({ toplevel: '/repo', is_toplevel: true }));
    expect(browse()!.disabled).toBe(false);
  });

  it('does not check typed input', async () => {
    canPickDirectory.mockReturnValue(true);
    await dialog.mount();
    await type(dialog.input(), '/typed/path');
    expect(toplevel).not.toHaveBeenCalled();
  });

  it('drops the result when the field was typed over during the check', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue('/repo/sub');
    let finish: (v: GitToplevel) => void = () => {};
    toplevel.mockReturnValue(new Promise((r) => (finish = r)));
    await dialog.mount();
    await click(browse()!);
    await type(dialog.input(), '/typed/instead');
    await act(async () => finish({ toplevel: '/repo', is_toplevel: false }));
    expect(dialog.input().value).toBe('/typed/instead');
  });

  it('drops an error when the field was typed over during the check', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue('/plain');
    let finish: (v: GitToplevel) => void = () => {};
    toplevel.mockReturnValue(new Promise((r) => (finish = r)));
    await dialog.mount();
    await click(browse()!);
    await type(dialog.input(), '/typed/instead');
    await act(async () => finish({ toplevel: null, is_toplevel: false }));
    expect(container.textContent).not.toContain('is not inside a git repository');
  });

  it('does not check a cancelled pick', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue(null);
    await dialog.mount();
    await click(browse()!);
    expect(toplevel).not.toHaveBeenCalled();
  });
});

describe('NewSessionForm: checking a picked Existing path', () => {
  const form = forms[1]!;

  it('accepts a top level without an error', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue('/wt');
    await form.mount();
    await click(browse()!);
    expect(form.input().value).toBe('/wt');
    expect(container.textContent).not.toContain('is not a git worktree');
    expect(container.textContent).not.toContain('is not the top level');
  });

  it('does not snap a subdirectory, and names the top level', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue('/clone/sub');
    toplevel.mockResolvedValue({ toplevel: '/clone', is_toplevel: false });
    await form.mount();
    await click(browse()!);
    expect(form.input().value).toBe('/clone/sub');
    expect(container.textContent).toContain('/clone/sub is not the top level');
    expect(container.textContent).toContain('top level: /clone)');
  });

  it('reports a non-worktree and keeps the path', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue('/plain');
    toplevel.mockResolvedValue({ toplevel: null, is_toplevel: false });
    await form.mount();
    await click(browse()!);
    expect(form.input().value).toBe('/plain');
    expect(container.textContent).toContain('/plain is not a git worktree.');
  });

  it('reports a failed check and keeps the path', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue('/wt');
    toplevel.mockRejectedValue(new Error('network down'));
    await form.mount();
    await click(browse()!);
    expect(form.input().value).toBe('/wt');
    expect(container.textContent).toContain('network down');
  });

  it('does not check typed input', async () => {
    canPickDirectory.mockReturnValue(true);
    await form.mount();
    await type(form.input(), '/typed/path');
    expect(toplevel).not.toHaveBeenCalled();
  });
});

describe('DirectoryPathInput: unmounted during the check', () => {
  it('reports nothing to its parent', async () => {
    canPickDirectory.mockReturnValue(true);
    pickDirectory.mockResolvedValue('/plain');
    let finish: (v: PickedOutcome | undefined) => void = () => {};
    const onChange = vi.fn();
    const onPickError = vi.fn();
    await render(
      createElement(DirectoryPathInput, {
        value: '',
        onChange,
        onPickError,
        onPicked: () => new Promise<PickedOutcome | undefined>((r) => (finish = r)),
      }),
    );
    await click(browse()!);
    expect(onChange).toHaveBeenCalledWith('/plain');
    onChange.mockClear();
    onPickError.mockClear();
    await act(async () => root.render(null));
    await act(async () => finish({ error: { raw: 'late' } }));
    expect(onChange).not.toHaveBeenCalled();
    expect(onPickError).not.toHaveBeenCalled();
  });
});
