// @vitest-environment happy-dom
//
// `RepositorySettingsDialog` (Issue #416, docs/design.md §39「画面」): the setup script's textarea and the
// wording around it, Save (`PATCH /api/repos/{id}`), a failure kept in the dialog, Cancel and Escape.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REPO } from '../../../.storybook/fixtures';
import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { RepoRecord } from '../../api/types';
import { Dialog } from '../Dialog/Dialog';
import { RepositorySettingsDialog } from './RepositorySettingsDialog';

const apiPatch = vi.fn<(path: string, body: unknown) => Promise<unknown>>();
const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiPatch: (path: string, body: unknown) => apiPatch(path, body),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body: unknown) => apiPut(path, body),
}));

let savedMax: number | null = null;
let savedAuto = false;
const settingsResponse = (max: number | null) => ({
  viewed_patterns: '',
  viewed_patterns_auto: false,
  viewed_patterns_confirm: true,
  max_managed_worktrees: max,
  auto_review_sessions: savedAuto,
  auto_review_sessions_since: savedAuto ? '2026-10-21T00:00:00Z' : null,
});

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
const onClose = vi.fn();

async function mount(repo: Pick<RepoRecord, 'id' | 'owner' | 'name' | 'setup_script'> = REPO) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(RepositorySettingsDialog, { repo, onClose })));
  });
}

const maxInput = () => container.querySelector('#repo-settings-max-worktrees') as HTMLInputElement;
async function typeMax(value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(maxInput(), value);
    maxInput().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const textarea = () => container.querySelector('textarea') as HTMLTextAreaElement;
const button = (name: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === name) as HTMLButtonElement;

async function type(value: string) {
  await act(async () => {
    // React tracks the value itself: set through the native setter so `onChange` fires.
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(textarea(), value);
    textarea().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  apiPatch.mockReset();
  apiPut.mockReset();
  apiGet.mockReset();
  savedMax = null;
  savedAuto = false;
  apiGet.mockImplementation(async () => settingsResponse(savedMax));
  onClose.mockReset();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.repos(), [REPO]);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('RepositorySettingsDialog', () => {
  it('names the repository and explains the field word for word', async () => {
    await mount();
    expect(container.querySelector('h2')!.textContent).toBe('Repository settings — noi/serpiff');
    expect(container.textContent).toContain(
      'Runs with /bin/sh each time a managed worktree is given to a session. $SERPIFF_REPO_PATH = the clone, $SERPIFF_WORKTREE_PATH = the worktree.',
    );
    expect(container.textContent).toContain('It may run code from pull requests. Set it only for repositories whose PR authors you trust.');
    expect(container.querySelector('label')!.textContent).toBe('Setup script');
  });

  it('starts with the saved script and focuses the textarea', async () => {
    await mount({ ...REPO, setup_script: 'make setup\n' });
    expect(textarea().value).toBe('make setup\n');
    expect(document.activeElement).toBe(textarea());
  });

  it('saves the script, then closes', async () => {
    apiPatch.mockResolvedValue({ ...REPO, setup_script: 'npm ci' });
    await mount();
    await type('npm ci');
    await act(async () => button('Save').click());
    expect(apiPatch).toHaveBeenCalledWith(`/api/repos/${REPO.id}`, { setup_script: 'npm ci' });
    expect(onClose).toHaveBeenCalledTimes(1);
    // The row in the repo list is replaced by the response at once.
    expect(qc.getQueryData<RepoRecord[]>(keys.repos())![0].setup_script).toBe('npm ci');
  });

  it('saves a blank text as null (no script)', async () => {
    apiPatch.mockResolvedValue({ ...REPO, setup_script: null });
    await mount({ ...REPO, setup_script: 'npm ci' });
    await type('  \n ');
    await act(async () => button('Save').click());
    expect(apiPatch).toHaveBeenCalledWith(`/api/repos/${REPO.id}`, { setup_script: null });
  });

  it('keeps the dialog open and shows the error when saving fails', async () => {
    apiPatch.mockRejectedValue(new ApiError(404, 'repo 1 not found'));
    await mount();
    await type('x');
    await act(async () => button('Save').click());
    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).toContain('repo 1 not found');
    expect(textarea().value).toBe('x');
  });

  it('closes on Cancel and Escape without saving', async () => {
    await mount();
    await act(async () => button('Cancel').click());
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(apiPatch).not.toHaveBeenCalled();
  });

  it('ignores Escape while an IME is composing', async () => {
    await mount();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  describe('keys', () => {
    const key = (init: KeyboardEventInit, target: EventTarget = document.body) => {
      const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(e);
      return e;
    };

    it('does not close on Escape while another modal is in the DOM, even with the focus on <body>', async () => {
      const other = document.createElement('div');
      other.setAttribute('aria-modal', 'true');
      document.body.appendChild(other);
      try {
        await mount();
        (document.activeElement as HTMLElement).blur();
        let e!: KeyboardEvent;
        await act(async () => void (e = key({ key: 'Escape' })));
        expect(onClose).not.toHaveBeenCalled();
        expect(e.defaultPrevented).toBe(false);
        // Nor does it take the other keys.
        await act(async () => void (e = key({ key: 'd' })));
        expect(e.defaultPrevented).toBe(false);
        expect(document.activeElement).toBe(document.body);
      } finally {
        other.remove();
      }
    });

    it('keeps single keys from the page when the focus fell to <body>, and brings it back', async () => {
      await mount();
      (document.activeElement as HTMLElement).blur();
      const behind = vi.fn();
      window.addEventListener('keydown', behind);
      let e!: KeyboardEvent;
      await act(async () => void (e = key({ key: 'd' })));
      expect(behind).not.toHaveBeenCalled();
      expect(e.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(container.querySelector('[role="dialog"]'));
      (document.activeElement as HTMLElement).blur();
      await act(async () => void (e = key({ key: 'Tab' })));
      window.removeEventListener('keydown', behind);
      expect(behind).not.toHaveBeenCalled();
      // Tab comes back to the first element (the × in the header).
      expect(document.activeElement).toBe(container.querySelector('button[aria-label="Close"]'));
    });

    it('does not take Cmd / Ctrl keys even with the focus on <body>', async () => {
      await mount();
      (document.activeElement as HTMLElement).blur();
      for (const init of [{ key: 'r', metaKey: true }, { key: 'r', ctrlKey: true }]) {
        let e!: KeyboardEvent;
        await act(async () => void (e = key(init)));
        expect(e.defaultPrevented).toBe(false);
      }
      expect(document.activeElement).toBe(document.body);
    });

    it('makes the field read-only (not disabled) while saving', async () => {
      let finish!: (v: unknown) => void;
      apiPatch.mockReturnValue(new Promise((r) => (finish = r)));
      await mount();
      await type('x');
      await act(async () => void button('Save').click());
      expect(button('Save').disabled).toBe(true);
      expect(textarea().readOnly).toBe(true);
      expect(textarea().disabled).toBe(false);
      await act(async () => finish({ ...REPO, setup_script: null }));
    });
  });
});

describe('RepositorySettingsDialog: Managed worktrees (docs/design.md §42)', () => {
  const HINT = "Up to this many checkouts are kept for this repository's sessions. Sessions beyond it get one when you open them.";
  const INVALID = 'Enter a whole number from 1 to 99, or leave it empty for the default.';

  it('has the field with its one-line description and a Default placeholder', async () => {
    await mount();
    expect(container.textContent).toContain('Managed worktrees');
    expect(container.textContent).toContain(HINT);
    expect(maxInput().placeholder).toBe('Default');
    expect(maxInput().value).toBe('');
  });

  it('is read-only until the saved number has loaded', async () => {
    let release: (v: unknown) => void = () => {};
    apiGet.mockImplementation(() => new Promise((r) => (release = r)));
    await mount();
    expect(maxInput().readOnly).toBe(true);
    await act(async () => release(settingsResponse(2)));
    await vi.waitFor(() => expect(maxInput().readOnly).toBe(false));
    expect(maxInput().value).toBe('2');
  });

  it('shows the saved number once it has loaded', async () => {
    savedMax = 5;
    await mount();
    await vi.waitFor(() => expect(maxInput().value).toBe('5'));
  });

  it('saves a changed number with PUT after the script, then closes', async () => {
    apiPatch.mockResolvedValue({ ...REPO });
    apiPut.mockResolvedValue(settingsResponse(4));
    await mount();
    await typeMax('4');
    await act(async () => button('Save').click());
    expect(apiPatch).toHaveBeenCalledTimes(1);
    expect(apiPut).toHaveBeenCalledWith(`/api/repos/${REPO.id}/settings`, { max_managed_worktrees: 4 });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('clears the setting with null when the field is emptied', async () => {
    savedMax = 5;
    apiPatch.mockResolvedValue({ ...REPO });
    apiPut.mockResolvedValue(settingsResponse(null));
    await mount();
    await vi.waitFor(() => expect(maxInput().value).toBe('5'));
    await typeMax('');
    await act(async () => button('Save').click());
    expect(apiPut).toHaveBeenCalledWith(`/api/repos/${REPO.id}/settings`, { max_managed_worktrees: null });
  });

  it('does not PUT when the number was not changed', async () => {
    savedMax = 5;
    apiPatch.mockResolvedValue({ ...REPO });
    await mount();
    await vi.waitFor(() => expect(maxInput().value).toBe('5'));
    await act(async () => button('Save').click());
    expect(apiPut).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(['0', '100', '-1', '2.5', 'abc'])('rejects %s inline and sends nothing', async (value) => {
    await mount();
    await typeMax(value);
    await act(async () => button('Save').click());
    expect(container.textContent).toContain(INVALID);
    expect(apiPatch).not.toHaveBeenCalled();
    expect(apiPut).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // The message is an alert tied to the field, and focus is back on it.
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(INVALID);
    expect(maxInput().getAttribute('aria-describedby')).toContain(container.querySelector('[role="alert"]')!.id);
    expect(document.activeElement).toBe(maxInput());
    // Editing again drops the message.
    await typeMax('3');
    expect(container.textContent).not.toContain(INVALID);
  });

  it('accepts the ends of the range', async () => {
    apiPatch.mockResolvedValue({ ...REPO });
    apiPut.mockResolvedValue(settingsResponse(99));
    await mount();
    await typeMax('99');
    await act(async () => button('Save').click());
    expect(apiPut).toHaveBeenCalledWith(`/api/repos/${REPO.id}/settings`, { max_managed_worktrees: 99 });
  });

  it('keeps the dialog open with the error when the PUT fails', async () => {
    apiPatch.mockResolvedValue({ ...REPO });
    apiPut.mockRejectedValue(new ApiError(400, 'max_managed_worktrees must be between 1 and 99'));
    await mount();
    await typeMax('7');
    await act(async () => button('Save').click());
    expect(container.textContent).toContain('The script was saved, but the other settings were not: max_managed_worktrees must be between 1 and 99');
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('RepositorySettingsDialog: Review requests (docs/design.md §45)', () => {
  const HINT = 'Prepares a free managed worktree and runs the setup script without you opening it. PRs from forks only get a session.';
  const autoBox = () => container.querySelector('input[type="checkbox"]') as HTMLInputElement;
  const clickAuto = () => act(async () => autoBox().click());

  it('has the field, its checkbox and the description word for word, unchecked by default', async () => {
    await mount();
    expect(container.textContent).toContain('Review requests');
    expect(autoBox().closest('label')!.textContent).toBe('Create a session when my review is requested');
    expect(container.textContent).toContain(HINT);
    await vi.waitFor(() => expect(autoBox().disabled).toBe(false));
    expect(autoBox().checked).toBe(false);
  });

  it('is disabled until the saved value has loaded, then shows it', async () => {
    savedAuto = true;
    let release: (v: unknown) => void = () => {};
    apiGet.mockImplementation(() => new Promise((r) => (release = r)));
    await mount();
    expect(autoBox().disabled).toBe(true);
    await act(async () => release(settingsResponse(null)));
    await vi.waitFor(() => expect(autoBox().disabled).toBe(false));
    expect(autoBox().checked).toBe(true);
  });

  it('saves only auto_review_sessions (never the read-only since) after the script, then closes', async () => {
    apiPatch.mockResolvedValue({ ...REPO });
    savedAuto = true;
    apiPut.mockResolvedValue({ ...settingsResponse(null), auto_review_sessions: false, auto_review_sessions_since: null });
    await mount();
    await vi.waitFor(() => expect(autoBox().checked).toBe(true));
    await clickAuto();
    await act(async () => button('Save').click());
    expect(apiPatch).toHaveBeenCalledTimes(1);
    expect(apiPut).toHaveBeenCalledTimes(1);
    expect(apiPut).toHaveBeenCalledWith(`/api/repos/${REPO.id}/settings`, { auto_review_sessions: false });
    // The script goes first.
    expect(apiPatch.mock.invocationCallOrder[0]).toBeLessThan(apiPut.mock.invocationCallOrder[0]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('turns it on with one PUT of the checkbox alone', async () => {
    apiPatch.mockResolvedValue({ ...REPO });
    apiPut.mockResolvedValue({ ...settingsResponse(null), auto_review_sessions: true, auto_review_sessions_since: '2026-10-21T00:00:00Z' });
    await mount();
    await vi.waitFor(() => expect(autoBox().disabled).toBe(false));
    await clickAuto();
    await act(async () => button('Save').click());
    expect(apiPut).toHaveBeenCalledWith(`/api/repos/${REPO.id}/settings`, { auto_review_sessions: true });
  });

  it('does not PUT when the checkbox was not changed, or was changed back', async () => {
    apiPatch.mockResolvedValue({ ...REPO });
    await mount();
    await vi.waitFor(() => expect(autoBox().disabled).toBe(false));
    await clickAuto();
    await clickAuto();
    await act(async () => button('Save').click());
    expect(apiPut).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the dialog open and says so when the settings failed to save', async () => {
    apiPatch.mockResolvedValue({ ...REPO });
    apiPut.mockRejectedValue(new ApiError(500, 'boom'));
    await mount();
    await vi.waitFor(() => expect(autoBox().disabled).toBe(false));
    await clickAuto();
    await act(async () => button('Save').click());
    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).toContain('The script was saved, but the other settings were not: boom');
  });

  it('sends the number and the checkbox together in one PUT', async () => {
    apiPatch.mockResolvedValue({ ...REPO });
    apiPut.mockResolvedValue({ ...settingsResponse(4), auto_review_sessions: true, auto_review_sessions_since: '2026-10-21T00:00:00Z' });
    await mount();
    await vi.waitFor(() => expect(autoBox().disabled).toBe(false));
    await typeMax('4');
    await clickAuto();
    await act(async () => button('Save').click());
    expect(apiPut).toHaveBeenCalledTimes(1);
    expect(apiPut).toHaveBeenCalledWith(`/api/repos/${REPO.id}/settings`, { max_managed_worktrees: 4, auto_review_sessions: true });
  });

  it('is a labelled group whose checkbox is described by the hint', async () => {
    await mount();
    const group = container.querySelector('[role="group"]')!;
    expect(container.querySelector(`#${group.getAttribute('aria-labelledby')}`)!.textContent).toBe('Review requests');
    expect(container.querySelector(`#${autoBox().getAttribute('aria-describedby')}`)!.textContent).toBe(HINT);
  });

  it('stays disabled and unchecked when the settings failed to load, and saving sends nothing', async () => {
    apiGet.mockRejectedValue(new ApiError(500, 'boom'));
    apiPatch.mockResolvedValue({ ...REPO });
    await mount();
    await vi.waitFor(() => expect(qc.getQueryState(keys.repoSettings(REPO.id))?.status).toBe('error'));
    await vi.waitFor(() => expect(container.textContent).toContain("Couldn't load the settings."));
    expect(autoBox().disabled).toBe(true);
    expect(autoBox().checked).toBe(false);
    await act(async () => button('Save').click());
    expect(apiPut).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('RepositorySettingsDialog on the shared Dialog (docs/design.md §48)', () => {
  const press = async (init: KeyboardEventInit, target: EventTarget = document) => {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    await act(async () => void target.dispatchEvent(e));
    return e;
  };

  it('closes on Escape; not during IME composition, nor while a dialog is above it', async () => {
    await mount();
    await press({ key: 'Escape', isComposing: true });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const above = createRoot(host);
    await act(async () => above.render(createElement(Dialog, { title: 'above', onClose: () => {} })));
    await press({ key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => above.unmount());
    host.remove();
    await press({ key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not close on a backdrop release after a press that started inside', async () => {
    await mount();
    const frame = container.querySelector('[role="dialog"]') as HTMLElement;
    await act(async () => {
      frame.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      frame.parentElement!.click();
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('takes the keys that arrive with the focus on <body>, and brings Tab back to the first element', async () => {
    await mount();
    (document.activeElement as HTMLElement).blur();
    const d = await press({ key: 'd' });
    expect(d.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(container.querySelector('[role="dialog"]'));
    (document.activeElement as HTMLElement).blur();
    const tab = await press({ key: 'Tab' });
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(container.querySelector('button[aria-label="Close"]'));
    (document.activeElement as HTMLElement).blur();
    const cmd = await press({ key: 'r', metaKey: true });
    expect(cmd.defaultPrevented).toBe(false);
  });

  it('keeps Tab inside: from the last element it wraps to the first', async () => {
    await mount();
    button('Save').focus();
    const e = await press({ key: 'Tab' });
    expect(e.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(container.querySelector('button[aria-label="Close"]'));
  });

  it('keeps the keys from the session panel it is drawn in', async () => {
    const seen = vi.fn();
    document.body.addEventListener('keydown', seen);
    await mount();
    await press({ key: 'ArrowDown' }, textarea());
    document.body.removeEventListener('keydown', seen);
    expect(seen).not.toHaveBeenCalled();
  });
});
