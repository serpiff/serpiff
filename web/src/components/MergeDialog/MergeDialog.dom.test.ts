// @vitest-environment happy-dom
//
// `MergeDialog` (Issue #433, docs/design.md §16 「マージと close」): the form
// is filled from the read, switching methods swaps the text, a merge sends
// what is shown and moves the dialog to the merged state, and a GitHub
// refusal shows inside the dialog.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { MergeInfo, SessionInfo, SetupInfo } from '../../api/types';
import { useAppStore } from '../../store';
import { Dialog } from '../Dialog/Dialog';
import { MergeDialog } from './MergeDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiDelete = vi.fn<(path: string) => Promise<unknown>>();
const confirmAction = vi.fn<(message: string) => Promise<boolean>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
  apiDelete: (path: string) => apiDelete(path),
}));
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  confirmAction: (message: string) => confirmAction(message),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PR = {
  id: 7,
  repo_id: 1,
  kind: { type: 'pull_request', number: 3 },
  title: 'Add the thing',
  base_ref: 'origin/main',
  head_sha: 'a'.repeat(40),
  merge_base_sha: 'b'.repeat(40),
  worktree_mode: 'external',
} as SessionInfo;

const OPEN: MergeInfo = {
  state: 'open',
  is_draft: false,
  mergeable: 'MERGEABLE',
  merge_state_status: 'CLEAN',
  review_decision: 'APPROVED',
  checks_state: 'SUCCESS',
  head_sha: PR.head_sha,
  head_matches: true,
  local_head_differs: false,
  base_ref_name: 'main',
  can_update: true,
  methods: ['merge', 'squash', 'rebase'],
  default_method: 'squash',
  messages: {
    merge: { title: 'Merge pull request #3', body: 'merge body' },
    squash: { title: 'Add the thing (#3)', body: 'squash body' },
  },
  delete_branch_on_merge: false,
  can_merge: true,
  can_close: true,
  can_reopen: false,
  can_delete_branch: false,
  head_branch: 'feature/x',
  merge_queue: false,
  merge_commit_sha: null,
  stack: null,
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

// What GitHub says now: a write changes it, so the re-read after a write agrees.
let current: MergeInfo;

beforeEach(() => {
  current = OPEN;
  apiGet.mockReset().mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return PR;
    if (path === '/api/repos') return [];
    if (path === '/api/sessions/7/merge') return current;
    throw new Error(`unexpected ${path}`);
  });
  apiPost.mockReset().mockImplementation(async () => current);
  apiDelete.mockReset().mockResolvedValue(undefined);
  confirmAction.mockReset().mockResolvedValue(true);
  useAppStore.setState({ selectedSessionId: 7, mergeSessionId: 7, partySnake: null, view: 'changes' });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ mergeSessionId: null });
});

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(MergeDialog)));
  });
  await settle();
}

function button(text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith(text));
  if (!found) throw new Error(`no button "${text}"`);
  return found;
}

function caret(): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
}

function menuRow(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((b) =>
    b.textContent?.startsWith(label),
  );
  if (!found) throw new Error(`no menu row "${label}"`);
  return found;
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
  await settle();
}

/** Picks `label` in the ▾ menu (the menu closes, the method changes). */
async function chooseMethod(label: string) {
  await click(caret()!);
  await click(menuRow(label));
}

async function keydown(el: Element, key: string) {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

/** Step 1 -> 2 -> merge, for the squash default. */
async function mergeSquash() {
  await click(button('Squash and merge'));
  await click(button('Confirm squash and merge'));
}

async function typeTitle(value: string) {
  await act(async () => {
    const input = titleInput();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function titleInput(): HTMLInputElement {
  return container.querySelector('input[aria-label="Commit title"]') as HTMLInputElement;
}

describe('MergeDialog', () => {
  it('fills the default method and its message, and says what is merged', async () => {
    await mount();
    expect(titleInput()).toBeNull();
    expect(container.textContent).toContain('Ready to merge');
    expect(container.textContent).toContain('Merges aaaaaaa into main — the head you are viewing');
    expect(button('Squash and merge').disabled).toBe(false);
    await click(button('Squash and merge'));
    expect(titleInput().value).toBe('Add the thing (#3)');
  });

  it('ends the main button with … (it opens the message step) but not the menu rows', async () => {
    await mount();
    expect(button('Squash and merge').textContent).toBe('Squash and merge…');
    await click(caret()!);
    const rows = [...container.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) expect(row.querySelector('[class*="menuName"]')!.textContent).not.toContain('…');
    await click(menuRow('Rebase and merge'));
    expect(button('Rebase and merge').textContent).toBe('Rebase and merge…');
  });

  it('is the merge dialog alone: no Close, no Reopen and no draft switch, which are rows of the Details panel (§68)', async () => {
    await mount();
    const summary = [...container.querySelectorAll<HTMLElement>('div')].find((d) => d.textContent?.startsWith('Merges '))!;
    const merge = button('Squash and merge');
    expect(summary.compareDocumentPosition(merge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const noSwitch = () => {
      for (const text of ['Close', 'Reopen', 'Convert to draft', 'Ready for review']) expect(() => button(text)).toThrow();
    };
    noSwitch();
    await click(merge);
    expect(container.textContent).toContain('Merges aaaaaaa into main');
    noSwitch();
    await click(button('Cancel'));
    for (const over of [{ is_draft: true }, { can_update: false }, { state: 'closed', can_reopen: true }] as const) {
      current = { ...OPEN, ...over };
      await act(async () => useAppStore.setState({ mergeSessionId: null }));
      await act(async () => useAppStore.setState({ mergeSessionId: 7 }));
      await settle();
      noSwitch();
    }
  });

  it('swaps in the other method’s default text, and a rebase has no message', async () => {
    await mount();
    await chooseMethod('Create a merge commit');
    expect(button('Create a merge commit')).toBeTruthy();
    await click(button('Create a merge commit'));
    expect(titleInput().value).toBe('Merge pull request #3');
    await click(button('Cancel'));
    await chooseMethod('Rebase and merge');
    await click(button('Rebase and merge'));
    expect(titleInput()).toBeNull();
    expect(button('Confirm rebase and merge')).toBeTruthy();
  });

  it('merges with the shown message, plays the reaction and turns into the merged state', async () => {
    const merged: MergeInfo = { ...OPEN, state: 'merged', can_delete_branch: true, merge_commit_sha: 'c0ffee00'.padEnd(40, '0') };
    apiPost.mockImplementation(async () => (current = merged));
    await mount();
    await click(button('Squash and merge'));
    expect(apiPost).not.toHaveBeenCalled();
    expect(confirmAction).not.toHaveBeenCalled();
    await click(button('Confirm squash and merge'));
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/7/merge', {
      method: 'squash',
      title: 'Add the thing (#3)',
      body: 'squash body',
      head_sha: PR.head_sha,
    });
    expect(useAppStore.getState().partySnake?.event).toBe('merge');
    expect(container.textContent).toContain('Merged as c0ffee0');
    expect(button('Delete branch')).toBeTruthy();
    expect(button('Delete session…')).toBeTruthy();
  });

  it('shows a GitHub refusal in the dialog and keeps the form', async () => {
    apiPost.mockRejectedValue(new ApiError(422, 'Head branch was modified.'));
    await mount();
    await mergeSquash();
    expect(container.textContent).toContain('GitHub refused the merge: Head branch was modified.');
    expect(button('Confirm squash and merge').disabled).toBe(false);
    expect(titleInput().value).toBe('Add the thing (#3)');
    expect(useAppStore.getState().partySnake).toBeNull();
  });

  it('on a moved head says so and reads the merge box again', async () => {
    const err = new ApiError(409, 'moved');
    (err as { code?: string }).code = 'head_moved';
    apiPost.mockRejectedValue(err);
    await mount();
    const reads = () => apiGet.mock.calls.filter(([p]) => p === '/api/sessions/7/merge').length;
    expect(reads()).toBe(1);
    await mergeSquash();
    expect(container.textContent).toContain(
      'New commits were pushed while this dialog was open. Check the new head and merge again.',
    );
    expect(reads()).toBe(2);
  });

  it('words a 504 as still finishing, not as a failure, and reads the merge box again', async () => {
    apiPost.mockRejectedValue(new ApiError(504, 'GitHub accepted the merge but has not finished it yet.'));
    await mount();
    const reads = () => apiGet.mock.calls.filter(([p]) => p === '/api/sessions/7/merge').length;
    await mergeSquash();
    expect(container.textContent).toContain('GitHub is still finishing the merge. Check again in a moment.');
    expect(container.textContent).not.toContain('Failed to merge');
    expect(container.textContent).not.toContain('has not finished it yet');
    expect(reads()).toBe(2);
  });

  it('shows Merging… while the merge is pending', async () => {
    let finish: (v: MergeInfo) => void = () => {};
    apiPost.mockImplementation(() => new Promise((r) => (finish = r as (v: MergeInfo) => void)));
    await mount();
    await click(button('Squash and merge'));
    await click(button('Confirm squash and merge'));
    expect(button('Merging…').disabled).toBe(true);
    await act(async () => finish({ ...OPEN, state: 'merged' }));
    await settle();
    expect(container.textContent).not.toContain('Merging…');
  });

  it('words any other failure as Failed to merge', async () => {
    apiPost.mockRejectedValue(new ApiError(502, 'bad gateway'));
    await mount();
    await mergeSquash();
    expect(container.textContent).toContain('Failed to merge: bad gateway');
  });

  it('disables the merge button with a reason when blocked', async () => {
    current = { ...OPEN, is_draft: true };
    await mount();
    expect(container.textContent).toContain('This pull request is still a draft.');
    expect(button('Squash and merge').disabled).toBe(true);
    expect(caret()!.disabled).toBe(true);
  });

  it('disables the ▾ too when the branch has conflicts', async () => {
    current = { ...OPEN, mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' };
    await mount();
    expect(container.textContent).toContain('This branch has conflicts that must be resolved.');
    expect(button('Squash and merge').disabled).toBe(true);
    expect(caret()!.disabled).toBe(true);
  });

  it('describes the merge button by the reason line', async () => {
    await mount();
    const reason = container.querySelector('[role="status"]')!;
    expect(reason.textContent).toBe('Ready to merge');
    expect(button('Squash and merge').getAttribute('aria-describedby')).toBe(reason.id);
  });

  it('focuses the merge button first, else the ▾', async () => {
    await mount();
    expect(document.activeElement).toBe(button('Squash and merge'));
  });

  it('focuses the frame first when merging is blocked', async () => {
    current = { ...OPEN, is_draft: true };
    await mount();
    expect(document.activeElement).toBe(container.querySelector('[role="dialog"]'));
  });

  it('says whose head it merges in the Commits view', async () => {
    useAppStore.setState({ view: 'commits' });
    await mount();
    expect(container.textContent).toContain("Merges aaaaaaa into main — the session's head");
  });

  it('puts the default text back when the method is switched after editing', async () => {
    await mount();
    await click(button('Squash and merge'));
    await typeTitle('My own title');
    expect(titleInput().value).toBe('My own title');
    await click(button('Cancel'));
    await click(button('Squash and merge'));
    expect(titleInput().value).toBe('Add the thing (#3)');
  });

  it('fills the form afresh each time it is opened', async () => {
    await mount();
    await chooseMethod('Rebase and merge');
    expect(button('Rebase and merge')).toBeTruthy();
    await act(async () => {
      useAppStore.setState({ mergeSessionId: null });
    });
    await act(async () => {
      useAppStore.setState({ mergeSessionId: 7 });
    });
    await settle();
    expect(button('Squash and merge')).toBeTruthy();
    await click(button('Squash and merge'));
    expect(titleInput().value).toBe('Add the thing (#3)');
  });

  it('sends one merge for a double click', async () => {
    let release: (v: unknown) => void = () => {};
    apiPost.mockImplementation(() => new Promise((r) => (release = r)));
    await mount();
    await click(button('Squash and merge'));
    const merge = button('Confirm squash and merge');
    await act(async () => {
      merge.click();
      merge.click();
    });
    expect(apiPost).toHaveBeenCalledTimes(1);
    await act(async () => release(OPEN));
  });

  it('words a refused branch deletion', async () => {
    current = { ...OPEN, state: 'closed', can_delete_branch: true };
    apiPost.mockRejectedValue(new ApiError(422, 'nope'));
    await mount();
    await click(button('Delete branch'));
    expect(container.textContent).toContain('GitHub refused the branch deletion: nope');
  });

  it('deletes the session through the confirmation, and closes', async () => {
    current = { ...OPEN, state: 'merged' };
    await mount();
    await click(button('Delete session…'));
    expect(confirmAction).toHaveBeenCalledWith('Delete session #3?');
    expect(apiDelete).toHaveBeenCalledWith('/api/sessions/7');
    expect(useAppStore.getState().mergeSessionId).toBeNull();
  });

  it('keeps the session when the confirmation is declined', async () => {
    current = { ...OPEN, state: 'merged' };
    confirmAction.mockResolvedValue(false);
    await mount();
    await click(button('Delete session…'));
    expect(apiDelete).not.toHaveBeenCalled();
    expect(useAppStore.getState().mergeSessionId).toBe(7);
  });

  it('puts the focus on the frame, not a button, once a write changes the state', async () => {
    const merged: MergeInfo = { ...OPEN, state: 'merged', can_delete_branch: true, merge_commit_sha: 'c'.repeat(40) };
    apiPost.mockImplementation(async () => (current = merged));
    await mount();
    expect(document.activeElement).toBe(button('Squash and merge'));
    await mergeSquash();
    expect(button('Delete branch')).toBeTruthy();
    expect(document.activeElement).toBe(container.querySelector('[role="dialog"]'));
  });

  it('focuses the frame of a merged pull request when opened, so Enter deletes nothing', async () => {
    current = { ...OPEN, state: 'merged', can_delete_branch: true };
    await mount();
    expect(button('Delete branch')).toBeTruthy();
    expect(document.activeElement).toBe(container.querySelector('[role="dialog"]'));
  });

  it('focuses the frame of a closed pull request when opened, so Enter deletes nothing', async () => {
    current = { ...OPEN, state: 'closed', can_delete_branch: true };
    await mount();
    expect(button('Delete branch')).toBeTruthy();
    expect(document.activeElement).toBe(container.querySelector('[role="dialog"]'));
  });

  it('brings the focus back to the frame when the pressed button goes away without a state change', async () => {
    current = { ...OPEN, state: 'merged', can_delete_branch: true, merge_commit_sha: 'c'.repeat(40) };
    apiPost.mockImplementation(async () => (current = { ...current, can_delete_branch: false, head_branch: null }));
    await mount();
    const del = button('Delete branch');
    del.focus();
    await click(del);
    expect(container.textContent).not.toContain('Delete branch');
    expect(document.activeElement).toBe(container.querySelector('[role="dialog"]'));
  });

  it('reads again after a failed write, keeping the error and the form', async () => {
    current = { ...OPEN, state: 'closed', can_delete_branch: true };
    apiPost.mockImplementation(async () => {
      current = { ...current, can_delete_branch: false };
      throw new ApiError(404, 'branch is gone');
    });
    await mount();
    const reads = () => apiGet.mock.calls.filter(([p]) => p === '/api/sessions/7/merge').length;
    expect(reads()).toBe(1);
    await click(button('Delete branch'));
    expect(reads()).toBe(2);
    expect(container.textContent).toContain('Failed to delete branch: branch is gone');
    expect(container.textContent).not.toContain('Delete branch ');
  });

  it('keeps Merged as <sha> when a later answer names no commit', async () => {
    const merged: MergeInfo = { ...OPEN, state: 'merged', merge_commit_sha: 'c0ffee00'.padEnd(40, '0') };
    apiPost.mockImplementation(async () => (current = merged));
    await mount();
    await mergeSquash();
    expect(container.textContent).toContain('Merged as c0ffee0');
    // GitHub's read a moment later still has no merge commit.
    current = { ...merged, merge_commit_sha: null };
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['session', 7, 'merge'], exact: true });
    });
    await settle();
    expect(container.textContent).toContain('Merged as c0ffee0');
  });

  it('focuses the frame when nothing can be pressed', async () => {
    current = { ...OPEN, methods: [], default_method: null };
    await mount();
    expect(document.activeElement).toBe(container.querySelector('[role="dialog"]'));
  });

  it('shows only the error, not the last open’s form, when the re-read fails', async () => {
    await mount();
    expect(caret()).not.toBeNull();
    await act(async () => {
      useAppStore.setState({ mergeSessionId: null });
    });
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return PR;
      if (path === '/api/repos') return [];
      throw new ApiError(502, 'GitHub returned 502');
    });
    await act(async () => {
      useAppStore.setState({ mergeSessionId: 7 });
    });
    await settle();
    expect(container.textContent).toContain('Failed to read the pull request: GitHub returned 502');
    expect(titleInput()).toBeNull();
    expect(caret()).toBeNull();
    expect(container.textContent).not.toContain('Squash and merge');
  });

  it('fills the message again when the head changes while open', async () => {
    await mount();
    await click(button('Squash and merge'));
    expect(titleInput().value).toBe('Add the thing (#3)');
    const moved = 'b'.repeat(40);
    current = {
      ...OPEN,
      head_sha: moved,
      messages: { ...OPEN.messages, squash: { title: 'Add the thing (#3) v2', body: 'new commits listed' } },
    };
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['session', 7, 'merge'], exact: true });
    });
    await settle();
    expect(titleInput().value).toBe('Add the thing (#3) v2');
    expect(container.querySelector('textarea')!.value).toBe('new commits listed');
  });

  it('keeps an edited message when the same head is read again', async () => {
    await mount();
    await click(button('Squash and merge'));
    await typeTitle('Mine');
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['session', 7, 'merge'], exact: true });
    });
    await settle();
    expect(titleInput().value).toBe('Mine');
  });

  it('sends the head that step 2 showed, even when a re-read moves it', async () => {
    await mount();
    await click(button('Squash and merge'));
    const moved = 'b'.repeat(40);
    current = { ...OPEN, head_sha: moved };
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['session', 7, 'merge'], exact: true });
    });
    await settle();
    // Confirm sends the head shown now (the refilled form's), never a stale one.
    await click(button('Confirm squash and merge'));
    expect(apiPost.mock.calls[0][1]).toMatchObject({ head_sha: moved });
  });

  it('shows no ▾ when only one method is allowed', async () => {
    current = { ...OPEN, methods: ['squash'] };
    await mount();
    expect(caret()).toBeNull();
    expect(button('Squash and merge')).toBeTruthy();
  });

  it('lists the allowed methods in GitHub order with the chosen one checked', async () => {
    await mount();
    await click(caret()!);
    const rows = [...container.querySelectorAll('[role="menuitemradio"]')];
    expect(rows.map((r) => r.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);
    expect(container.querySelector('[role="menu"]')!.textContent).toContain(
      'The commits from this branch will be combined into one commit in the base branch.',
    );
    expect(rows[0].textContent).toContain('Create a merge commit');
    expect(document.activeElement).toBe(rows[1]);
  });

  it('moves between menu rows with the arrow keys, Home and End', async () => {
    await mount();
    await click(caret()!);
    await keydown(document.activeElement!, 'ArrowDown');
    expect(document.activeElement).toBe(menuRow('Rebase and merge'));
    await keydown(document.activeElement!, 'ArrowDown');
    expect(document.activeElement).toBe(menuRow('Create a merge commit'));
    await keydown(document.activeElement!, 'End');
    expect(document.activeElement).toBe(menuRow('Rebase and merge'));
    await keydown(document.activeElement!, 'Home');
    expect(document.activeElement).toBe(menuRow('Create a merge commit'));
  });

  it('closes the menu, not the dialog, on Esc and on an outside press', async () => {
    await mount();
    await click(caret()!);
    await keydown(document.activeElement!, 'Escape');
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(useAppStore.getState().mergeSessionId).toBe(7);
    expect(document.activeElement).toBe(caret());
    await click(caret()!);
    await act(async () => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(useAppStore.getState().mergeSessionId).toBe(7);
  });

  it('closes the menu on a press elsewhere inside Merge, but not on a dialog above it (Issue #978, §48)', async () => {
    await mount();
    await click(caret()!);
    const above = document.createElement('div');
    above.setAttribute('data-modal-layer', '');
    above.innerHTML = '<button id="above-btn">Close</button>';
    document.body.appendChild(above);
    try {
      await act(async () => {
        document.getElementById('above-btn')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      });
      expect(container.querySelector('[role="menu"]')).not.toBeNull();
    } finally {
      above.remove();
    }
    // Merge's own layer contains the menu, so a press in it (outside the menu) is an ordinary outside press.
    await act(async () => {
      document.querySelector('[data-modal-layer]')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(useAppStore.getState().mergeSessionId).toBe(7);
  });

  it('selecting a menu row changes the method and message without merging', async () => {
    await mount();
    await chooseMethod('Create a merge commit');
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button('Create a merge commit'));
    await click(button('Create a merge commit'));
    expect(titleInput().value).toBe('Merge pull request #3');
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('enters the commit message step without sending, and Confirm sends', async () => {
    await mount();
    await click(button('Squash and merge'));
    expect(apiPost).not.toHaveBeenCalled();
    expect(confirmAction).not.toHaveBeenCalled();
    expect(caret()).toBeNull();
    expect(document.activeElement).toBe(titleInput());
    expect(container.textContent).toContain('Merges aaaaaaa');
    expect(container.textContent).toContain('Ready to merge');
    await click(button('Confirm squash and merge'));
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it('Cancel returns to step 1 and sends nothing', async () => {
    await mount();
    await click(button('Squash and merge'));
    await click(button('Cancel'));
    expect(titleInput()).toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button('Squash and merge'));
  });

  it('Esc in step 2 returns to step 1 and keeps the dialog open', async () => {
    await mount();
    await click(button('Squash and merge'));
    await keydown(document.activeElement!, 'Escape');
    expect(useAppStore.getState().mergeSessionId).toBe(7);
    expect(titleInput()).toBeNull();
    expect(document.activeElement).toBe(button('Squash and merge'));
  });

  it('a rebase has no fields in step 2 and focuses Confirm', async () => {
    current = { ...OPEN, default_method: 'rebase' };
    await mount();
    await click(button('Rebase and merge'));
    expect(titleInput()).toBeNull();
    expect(container.querySelector('textarea')).toBeNull();
    expect(document.activeElement).toBe(button('Confirm rebase and merge'));
  });

  it('can not enter step 2 while blocked', async () => {
    current = { ...OPEN, is_draft: true };
    await mount();
    await click(button('Squash and merge'));
    expect(titleInput()).toBeNull();
  });

  async function reread() {
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['session', 7, 'merge'], exact: true });
    });
    await settle();
  }

  it('keeps a method picked in the menu, and step 2, when a re-read moves the head', async () => {
    await mount();
    await chooseMethod('Create a merge commit');
    await click(button('Create a merge commit'));
    current = {
      ...OPEN,
      head_sha: 'b'.repeat(40),
      messages: { ...OPEN.messages, merge: { title: 'Merge pull request #3 v2', body: 'merge body v2' } },
    };
    await reread();
    expect(button('Confirm merge')).toBeTruthy();
    expect(titleInput().value).toBe('Merge pull request #3 v2');
  });

  it('keeps the picked method after a head_moved refusal', async () => {
    const err = new ApiError(409, 'moved');
    (err as { code?: string }).code = 'head_moved';
    apiPost.mockImplementation(async () => {
      current = { ...OPEN, head_sha: 'b'.repeat(40) };
      throw err;
    });
    await mount();
    await chooseMethod('Rebase and merge');
    await click(button('Rebase and merge'));
    await click(button('Confirm rebase and merge'));
    expect(button('Confirm rebase and merge')).toBeTruthy();
    expect(container.textContent).toContain('New commits were pushed');
  });

  it('does not look at the commit title for the step 1 button', async () => {
    await mount();
    await click(button('Squash and merge'));
    await typeTitle('');
    expect(button('Confirm squash and merge').disabled).toBe(true);
    await click(button('Cancel'));
    expect(button('Squash and merge').disabled).toBe(false);
    await click(button('Squash and merge'));
    expect(titleInput().value).toBe('Add the thing (#3)');
  });

  it('closes an open menu when step 2 starts, so one Esc cancels step 2 and Cancel does not reopen it', async () => {
    await mount();
    await click(caret()!);
    await click(button('Squash and merge'));
    expect(container.querySelector('[role="menu"]')).toBeNull();
    await keydown(document.activeElement!, 'Escape');
    expect(titleInput()).toBeNull();
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(useAppStore.getState().mergeSessionId).toBe(7);
    await click(button('Squash and merge'));
    await click(button('Cancel'));
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  it('ignores Esc in step 2 while the merge is in flight', async () => {
    let release: (v: unknown) => void = () => {};
    apiPost.mockImplementation(() => new Promise((r) => (release = r)));
    await mount();
    await click(button('Squash and merge'));
    await act(async () => {
      button('Confirm squash and merge').click();
    });
    await keydown(document.activeElement ?? document.body, 'Escape');
    expect(useAppStore.getState().mergeSessionId).toBe(7);
    expect(button('Merging…')).toBeTruthy();
    await act(async () => release(OPEN));
  });

  it('ignores a held Enter on Confirm', async () => {
    await mount();
    await click(button('Squash and merge'));
    const confirmButton = button('Confirm squash and merge');
    const held = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
    await act(async () => {
      confirmButton.dispatchEvent(held);
    });
    expect(held.defaultPrevented).toBe(true);
    const first = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    await act(async () => {
      confirmButton.dispatchEvent(first);
    });
    expect(first.defaultPrevented).toBe(false);
  });

  it('closes the menu and keeps focus in the dialog when a re-read blocks merging', async () => {
    await mount();
    await click(caret()!);
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
    current = { ...OPEN, is_draft: true };
    await reread();
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(caret()!.disabled).toBe(true);
    expect(document.activeElement).toBe(container.querySelector('[role="dialog"]'));
  });

  it('leaves step 2 when a re-read takes the chosen method away', async () => {
    await mount();
    await click(button('Squash and merge'));
    current = { ...OPEN, methods: ['merge'], default_method: 'merge' };
    await reread();
    expect(titleInput()).toBeNull();
    expect(button('Create a merge commit')).toBeTruthy();
    expect(document.activeElement).toBe(button('Create a merge commit'));
  });

  it('returns focus to the ▾ when the menu is closed by a press outside', async () => {
    await mount();
    await click(caret()!);
    expect(container.querySelector('[role="menu"]')!.contains(document.activeElement)).toBe(true);
    await act(async () => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(document.activeElement).toBe(caret());
  });

  it('closes the menu on Tab, and gives the menu an id the ▾ points at', async () => {
    await mount();
    await click(caret()!);
    const menu = container.querySelector('[role="menu"]')!;
    expect(caret()!.getAttribute('aria-controls')).toBe(menu.id);
    expect(menu.querySelector('[role="menuitemradio"]')!.getAttribute('tabindex')).toBe('-1');
    await keydown(document.activeElement!, 'Tab');
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  it('closes when the session is not a pull request', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return { ...PR, kind: { type: 'local_branch', name: 'b' }, branch_pr: null };
      if (path === '/api/repos') return [];
      return current;
    });
    await mount();
    expect(useAppStore.getState().mergeSessionId).toBeNull();
  });
});

describe('MergeDialog in a stack', () => {
  const stack = (position: number, size: number, below: NonNullable<MergeInfo['stack']>['below']): MergeInfo['stack'] => ({
    number: 5,
    position,
    size,
    below,
  });
  const BELOW = [
    { number: 141, title: 'Second step', is_draft: false, head_sha: 'b'.repeat(40) },
    { number: 140, title: 'First step', is_draft: true, head_sha: 'c'.repeat(40) },
  ];
  const notice = () => container.querySelector('[data-stack-notice]');

  beforeEach(() => {
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return PR;
      if (path === '/api/repos') return [{ id: 1, owner: 'mika', name: 'app' }];
      if (path === '/api/sessions/7/merge') return current;
      throw new Error(`unexpected ${path}`);
    });
  });

  it('warns about the steps below, with links, a Draft mark and short SHAs', async () => {
    current = { ...OPEN, stack: stack(3, 3, BELOW) };
    await mount();
    expect(notice()?.textContent).toContain('This pull request is 3 of 3 in a stack.');
    const rows = [...container.querySelectorAll('[data-stack-notice] li')];
    expect(rows.map((r) => r.textContent)).toEqual(['#141Second stepbbbbbbb', '#140First stepDraftccccccc']);
    expect(rows[0].querySelector('a')?.getAttribute('href')).toBe('https://github.com/mika/app/pull/141');
    // A draft below does not block the merge.
    expect(button('Squash and merge').disabled).toBe(false);
  });

  it('words a single step below in the singular', async () => {
    current = { ...OPEN, stack: stack(2, 3, BELOW.slice(1)) };
    await mount();
    expect(notice()?.textContent).toContain('also merges the open pull request below it, as its own commit');
    await click(button('Squash and merge'));
    expect(container.textContent).toContain('Also merges #140 below this one.');
  });

  it('shows the numbers as text when the repository is not known', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return PR;
      if (path === '/api/repos') return [];
      if (path === '/api/sessions/7/merge') return current;
      throw new Error(`unexpected ${path}`);
    });
    current = { ...OPEN, stack: stack(3, 3, BELOW) };
    await mount();
    expect(notice()?.querySelectorAll('li').length).toBe(2);
    expect(notice()?.querySelector('a')).toBeNull();
  });

  it('shows no notice for a merged or closed pull request in a stack', async () => {
    for (const patch of [{ state: 'merged' as const }, { state: 'closed' as const, can_reopen: true }]) {
      current = { ...OPEN, ...patch, stack: stack(3, 3, BELOW) };
      qc.clear();
      await mount();
      expect(notice()).toBeNull();
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  it('points the buttons at the notice and the Also merges line', async () => {
    current = { ...OPEN, stack: stack(3, 3, BELOW) };
    await mount();
    expect(button('Squash and merge').getAttribute('aria-describedby')).toBe('merge-dialog-reason merge-dialog-stack-notice');
    await click(button('Squash and merge'));
    expect(button('Confirm squash and merge').getAttribute('aria-describedby')).toBe('merge-dialog-reason merge-dialog-also-merges');
  });

  it('says nothing for the lowest step and outside a stack', async () => {
    current = { ...OPEN, stack: stack(1, 3, []) };
    await mount();
    expect(notice()).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    qc.clear();
    current = OPEN;
    await mount();
    expect(notice()).toBeNull();
  });

  it('puts one line above Confirm in step 2, and moves the notice out', async () => {
    current = { ...OPEN, stack: stack(3, 3, BELOW) };
    await mount();
    expect(container.textContent).not.toContain('Also merges');
    await click(button('Squash and merge'));
    expect(container.textContent).toContain('Also merges #141, #140 below this one.');
    expect(notice()).toBeNull();
  });
});

describe('MergeDialog while GitHub is still computing', () => {
  const mergeReads = () => apiGet.mock.calls.filter(([p]) => p === '/api/sessions/7/merge').length;
  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  beforeEach(() => {
    current = { ...OPEN, mergeable: 'UNKNOWN', merge_state_status: 'UNKNOWN' };
    vi.useFakeTimers();
  });

  it('reads once more after 3 seconds, once only, then says to reopen', async () => {
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(MergeDialog)));
    });
    for (let i = 0; i < 5; i++) await advance(1);
    expect(mergeReads()).toBe(1);
    expect(container.textContent).toContain('Checking whether this can be merged…');
    await advance(2900);
    expect(mergeReads()).toBe(1);
    await advance(200);
    expect(mergeReads()).toBe(2);
    await advance(10000);
    expect(mergeReads()).toBe(2);
    expect(container.textContent).toContain('Still checking. Close and reopen this dialog to check again.');
  });

  it('does not say "Still checking" while the retry is on its way', async () => {
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(MergeDialog)));
    });
    for (let i = 0; i < 5; i++) await advance(1);
    let release: (v: unknown) => void = () => {};
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/sessions/7/merge') return new Promise((r) => (release = r));
      if (path.split('?')[0] === '/api/sessions/7') return PR;
      return [];
    });
    await advance(3100);
    expect(container.textContent).not.toContain('Still checking');
    await act(async () => release(current));
    await advance(1);
    expect(container.textContent).toContain('Still checking');
  });

  it('reads again 3 seconds after a write, and not at all if closed first', async () => {
    current = { ...OPEN, state: 'closed', can_delete_branch: true };
    apiPost.mockImplementation(async () => current);
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(MergeDialog)));
    });
    for (let i = 0; i < 5; i++) await advance(1);
    await act(async () => {
      button('Delete branch').click();
    });
    for (let i = 0; i < 5; i++) await advance(1);
    expect(mergeReads()).toBe(1);
    await advance(2800);
    expect(mergeReads()).toBe(1);
    await advance(300);
    expect(mergeReads()).toBe(2);
    // A second write, then closing before the timer fires.
    await act(async () => {
      button('Delete branch').click();
    });
    for (let i = 0; i < 5; i++) await advance(1);
    await act(async () => {
      useAppStore.setState({ mergeSessionId: null });
    });
    await advance(10000);
    expect(mergeReads()).toBe(2);
  });

  it('keeps reading after a 504 until the state changes, then drops the notice and step 2', async () => {
    current = { ...OPEN };
    apiPost.mockRejectedValue(new ApiError(504, 'GitHub accepted the merge but has not finished it yet.'));
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(MergeDialog)));
    });
    for (let i = 0; i < 5; i++) await advance(1);
    await act(async () => {
      button('Squash and merge').click();
    });
    await advance(1);
    await act(async () => {
      button('Confirm squash and merge').click();
    });
    for (let i = 0; i < 5; i++) await advance(1);
    const after504 = mergeReads();
    expect(container.textContent).toContain('GitHub is still finishing the merge.');
    await advance(3100);
    await advance(3100);
    expect(mergeReads()).toBeGreaterThanOrEqual(after504 + 2);
    expect(container.textContent).toContain('GitHub is still finishing the merge.');
    current = { ...OPEN, state: 'merged', merge_commit_sha: 'c0ffee00'.padEnd(40, '0') };
    await advance(3100);
    expect(container.textContent).not.toContain('GitHub is still finishing the merge.');
    expect(container.textContent).toContain('Merged as c0ffee0');
    expect(container.querySelector('input[aria-label="Commit title"]')).toBeNull();
  });

  it('counts the polling after a 504 as a running merge for the store, until the state changes', async () => {
    current = { ...OPEN };
    apiPost.mockRejectedValue(new ApiError(504, 'GitHub accepted the merge but has not finished it yet.'));
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(MergeDialog)));
    });
    for (let i = 0; i < 5; i++) await advance(1);
    await act(async () => {
      button('Squash and merge').click();
    });
    await advance(1);
    await act(async () => {
      button('Confirm squash and merge').click();
    });
    for (let i = 0; i < 5; i++) await advance(1);
    expect(container.textContent).toContain('GitHub is still finishing the merge.');
    expect(useAppStore.getState().mergeRunningFor).toBe(7);
    await advance(3100);
    expect(useAppStore.getState().mergeRunningFor).toBe(7);
    current = { ...OPEN, state: 'merged', merge_commit_sha: 'c0ffee00'.padEnd(40, '0') };
    await advance(3100);
    expect(useAppStore.getState().mergeRunningFor).toBeNull();
    useAppStore.setState({ mergeRunningFor: null });
  });

  it('stops counting when the polling after a 504 gives up (the notice stays)', async () => {
    current = { ...OPEN };
    apiPost.mockRejectedValue(new ApiError(504, 'GitHub accepted the merge but has not finished it yet.'));
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(MergeDialog)));
    });
    for (let i = 0; i < 5; i++) await advance(1);
    await act(async () => {
      button('Squash and merge').click();
    });
    await advance(1);
    await act(async () => {
      button('Confirm squash and merge').click();
    });
    for (let i = 0; i < 5; i++) await advance(1);
    expect(useAppStore.getState().mergeRunningFor).toBe(7);
    for (let i = 0; i < 12; i++) await advance(3100);
    expect(container.textContent).toContain('GitHub is still finishing the merge.');
    expect(useAppStore.getState().mergeRunningFor).toBeNull();
  });

  it('clears an old error and plays the reaction when the reread after a 504 is merged, not when closed', async () => {
    for (const state of ['merged', 'closed'] as const) {
      current = { ...OPEN };
      qc.clear();
      useAppStore.setState({ partySnake: null });
      apiPost
        .mockReset()
        .mockRejectedValueOnce(new ApiError(504, 'x'))
        .mockRejectedValueOnce(new ApiError(422, 'A merge of this pull request is already in progress on GitHub.'));
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client: qc }, createElement(MergeDialog)));
      });
      for (let i = 0; i < 5; i++) await advance(1);
      await act(async () => {
        button('Squash and merge').click();
      });
      await advance(1);
      await act(async () => {
        button('Confirm squash and merge').click();
      });
      for (let i = 0; i < 5; i++) await advance(1);
      // A send again meanwhile is refused with a 422 that must not outlive the state change.
      await act(async () => {
        button('Confirm squash and merge').click();
      });
      for (let i = 0; i < 5; i++) await advance(1);
      expect(container.textContent).toContain('GitHub refused the merge');
      current = { ...OPEN, state, can_reopen: state === 'closed' };
      await advance(3100);
      expect(container.textContent).not.toContain('GitHub refused the merge');
      expect(useAppStore.getState().partySnake?.event).toBe(state === 'merged' ? 'merge' : undefined);
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  async function startMerge() {
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(MergeDialog)));
    });
    for (let i = 0; i < 5; i++) await advance(1);
    await act(async () => {
      button('Squash and merge').click();
    });
    await advance(1);
    await act(async () => {
      button('Confirm squash and merge').click();
    });
    for (let i = 0; i < 5; i++) await advance(1);
  }

  it('treats a lost connection that returns after 25 seconds like a 504', async () => {
    current = { ...OPEN };
    let fail: (e: Error) => void = () => {};
    apiPost.mockImplementation(() => new Promise((_, rej) => (fail = rej)));
    await startMerge();
    await advance(26000);
    await act(async () => fail(new ApiError(0, 'Load failed')));
    for (let i = 0; i < 5; i++) await advance(1);
    expect(container.textContent).toContain('GitHub is still finishing the merge.');
    expect(container.textContent).not.toContain('Load failed');
    const reads = mergeReads();
    await advance(3100);
    expect(mergeReads()).toBe(reads + 1);
  });

  it('words a lost connection that returns at once as a failure', async () => {
    current = { ...OPEN };
    apiPost.mockRejectedValue(new ApiError(0, 'Load failed'));
    await startMerge();
    expect(container.textContent).toContain('Failed to merge: Load failed');
    expect(container.textContent).not.toContain('GitHub is still finishing the merge.');
  });

  it('treats 422 merge_in_progress as still being processed, not as a refusal', async () => {
    current = { ...OPEN };
    const err = new ApiError(422, 'A merge of this pull request is already in progress on GitHub.');
    (err as { code?: string }).code = 'merge_in_progress';
    apiPost.mockRejectedValue(err);
    await startMerge();
    expect(container.textContent).toContain('GitHub is still finishing the merge.');
    expect(container.textContent).not.toContain('GitHub refused the merge');
    const reads = mergeReads();
    await advance(3100);
    expect(mergeReads()).toBe(reads + 1);
  });

  it('drops the answer of a write that comes after the dialog was closed, and plays no reaction', async () => {
    current = { ...OPEN };
    let done: (v: MergeInfo) => void = () => {};
    apiPost.mockImplementation(() => new Promise((r) => (done = r as (v: MergeInfo) => void)));
    await startMerge();
    await act(async () => {
      useAppStore.setState({ mergeSessionId: null });
    });
    await act(async () => done({ ...OPEN, state: 'merged' }));
    for (let i = 0; i < 5; i++) await advance(1);
    expect(useAppStore.getState().partySnake).toBeNull();
  });

  it('drops a 504 that comes after the dialog was closed', async () => {
    current = { ...OPEN };
    let fail: (e: Error) => void = () => {};
    apiPost.mockImplementation(() => new Promise((_, rej) => (fail = rej)));
    await startMerge();
    await act(async () => {
      useAppStore.setState({ mergeSessionId: null });
    });
    await act(async () => fail(new ApiError(504, 'x')));
    await act(async () => {
      useAppStore.setState({ mergeSessionId: 7 });
    });
    for (let i = 0; i < 5; i++) await advance(1);
    const reads = mergeReads();
    await advance(10000);
    expect(container.textContent).not.toContain('GitHub is still finishing the merge.');
    expect(mergeReads()).toBe(reads);
  });

  it('reflects the answer in the same session opened again', async () => {
    current = { ...OPEN };
    let fail: (e: Error) => void = () => {};
    apiPost.mockImplementation(() => new Promise((_, rej) => (fail = rej)));
    await startMerge();
    await act(async () => {
      useAppStore.setState({ mergeSessionId: null });
    });
    await act(async () => {
      useAppStore.setState({ mergeSessionId: 7 });
    });
    for (let i = 0; i < 5; i++) await advance(1);
    await act(async () => fail(new ApiError(504, 'x')));
    for (let i = 0; i < 5; i++) await advance(1);
    expect(container.textContent).toContain('GitHub is still finishing the merge.');
  });

  it('stops reading after ten rereads of a 504, and when the dialog is closed', async () => {
    current = { ...OPEN };
    apiPost.mockRejectedValue(new ApiError(504, 'x'));
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(MergeDialog)));
    });
    for (let i = 0; i < 5; i++) await advance(1);
    await act(async () => {
      button('Squash and merge').click();
    });
    await advance(1);
    await act(async () => {
      button('Confirm squash and merge').click();
    });
    for (let i = 0; i < 5; i++) await advance(1);
    const start = mergeReads();
    for (let i = 0; i < 15; i++) await advance(3100);
    const total = mergeReads();
    expect(total - start).toBe(10);
    await act(async () => {
      useAppStore.setState({ mergeSessionId: null });
    });
    await advance(10000);
    expect(mergeReads()).toBe(total);
  });

  it('does not let a retry that returns after a reopen mark the new open', async () => {
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(MergeDialog)));
    });
    for (let i = 0; i < 5; i++) await advance(1);
    let release: (v: unknown) => void = () => {};
    let hold = true;
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/sessions/7/merge') return hold ? new Promise((r) => (release = r)) : current;
      if (path.split('?')[0] === '/api/sessions/7') return PR;
      return [];
    });
    await advance(3100);
    await act(async () => {
      useAppStore.setState({ mergeSessionId: null });
    });
    hold = false;
    await act(async () => {
      useAppStore.setState({ mergeSessionId: 7 });
    });
    for (let i = 0; i < 5; i++) await advance(1);
    await act(async () => release(current));
    await advance(1);
    expect(container.textContent).not.toContain('Still checking');
  });

  it('retries again for an UNKNOWN that follows a write', async () => {
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(MergeDialog)));
    });
    for (let i = 0; i < 5; i++) await advance(1);
    await advance(3100);
    expect(mergeReads()).toBe(2);
    expect(container.textContent).toContain('Still checking');
    // A write goes through (here: the branch deletion of a closed pull request), and GitHub is computing once more.
    apiPost.mockImplementation(async () => (current = { ...OPEN, state: 'closed', can_delete_branch: true }));
    current = { ...OPEN, state: 'closed', can_delete_branch: true };
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['session', 7, 'merge'], exact: true });
    });
    for (let i = 0; i < 5; i++) await advance(1);
    apiPost.mockImplementation(async () => (current = { ...OPEN, mergeable: 'UNKNOWN', merge_state_status: 'UNKNOWN' }));
    await act(async () => {
      button('Delete branch').click();
    });
    for (let i = 0; i < 5; i++) await advance(1);
    const before = mergeReads();
    expect(container.textContent).not.toContain('Still checking');
    await advance(3100);
    // The post-write re-read and the retry are two reads.
    expect(mergeReads() - before).toBe(2);
  });

  it('leaves no timer behind when closed first', async () => {
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(MergeDialog)));
    });
    for (let i = 0; i < 5; i++) await advance(1);
    await act(async () => {
      useAppStore.setState({ mergeSessionId: null });
    });
    await advance(10000);
    expect(mergeReads()).toBe(1);
  });
});

describe('MergeDialog on the shared Dialog (docs/design.md §48)', () => {
  const press = async (init: KeyboardEventInit) => {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    await act(async () => void document.dispatchEvent(e));
    return e;
  };
  const frame = () => container.querySelector<HTMLElement>('[role="dialog"]')!;

  it('puts the state on the frame', async () => {
    await mount();
    expect(frame().dataset.state).toBe('open');
  });

  it('takes no Escape while a dialog is above, nor during IME composition', async () => {
    await mount();
    await press({ key: 'Escape', isComposing: true });
    expect(useAppStore.getState().mergeSessionId).toBe(7);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const above = createRoot(host);
    act(() => above.render(createElement(Dialog, { title: 'above', onClose: () => {} })));
    await press({ key: 'Escape' });
    expect(useAppStore.getState().mergeSessionId).toBe(7);
    act(() => above.unmount());
    host.remove();
    await press({ key: 'Escape' });
    expect(useAppStore.getState().mergeSessionId).toBeNull();
  });

  it('Shift+Tab from a menu row closes the menu and goes back from the ▾, to the merge button', async () => {
    await mount();
    await click(caret()!);
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('button[data-first-focus]'));
  });

  it('keeps Tab inside the dialog', async () => {
    await mount();
    (document.activeElement as HTMLElement).blur();
    const e = await press({ key: 'Tab' });
    expect(e.defaultPrevented).toBe(true);
    expect(frame().contains(document.activeElement)).toBe(true);
  });
});

// Issue #1167 (docs/design.md §68): the draft switch is Details'; the dialog only says so.
describe('MergeDialog on a draft', () => {
  it('says it is a draft and points at Details, with no button of its own', async () => {
    current = { ...OPEN, is_draft: true, merge_state_status: 'DRAFT' };
    await mount();
    const reason = container.querySelector('[role="status"]')!;
    expect(reason.textContent).toContain('This pull request is still a draft.');
    expect(reason.textContent).toContain('Mark it ready for review in Details.');
    expect(reason.querySelector('button')).toBeNull();
    expect(button('Squash and merge').disabled).toBe(true);
    expect(() => button('Ready for review')).toThrow();
  });

  it('gives the hint only when the draft is the reason and the viewer can change it (not for a missing merge or update permission or a merge queue)', async () => {
    for (const over of [{ can_merge: false }, { merge_queue: true }, { can_update: false }] as const) {
      current = { ...OPEN, is_draft: true, ...over };
      await act(async () => useAppStore.setState({ mergeSessionId: null }));
      await act(async () => useAppStore.setState({ mergeSessionId: 7 }));
      await mount();
      expect(container.textContent).not.toContain('in Details');
    }
  });

  it('Review\'s title keeps the session\'s head, so a head that moved shows as a title different from the summary', async () => {
    current = { ...OPEN, head_sha: 'e'.repeat(40) };
    await mount();
    expect(container.querySelector('[role="dialog"]')!.textContent).toContain('@ aaaaaaa');
    expect(container.textContent).toContain('Merges eeeeeee');
  });
});

// Issue #1167 (docs/design.md §68 「ヘッダーのマージの入口と片付け」): the dialog the Develop header opens, for a
// branch session whose pull request is in `branch_pr`.
describe('MergeDialog in the Develop screen', () => {
  const BRANCH = {
    ...PR,
    kind: { type: 'local_branch', name: 'feature/x' },
    head_sha: 'c'.repeat(40),
    branch_pr: { number: 3, title: 'Add the thing', state: 'open', head_sha: 'a'.repeat(40) },
  } as SessionInfo;
  const REPO = { id: 1, owner: 'noi', name: 'serpiff', clone_session_id: null, clone_missing: false };

  beforeEach(() => {
    useAppStore.setState({ appMode: 'develop', developDeleteRequest: null });
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return BRANCH;
      if (path === '/api/repos') return [REPO];
      if (path === '/api/sessions/7/merge') return current;
      throw new Error(`unexpected ${path}`);
    });
  });

  afterEach(() => {
    useAppStore.setState({ appMode: 'review', developDeleteRequest: null });
  });

  it('opens for a branch session and says what is merged: the pull request\'s head into its base', async () => {
    current = { ...OPEN, base_ref_name: 'develop' };
    await mount();
    expect(useAppStore.getState().mergeSessionId).toBe(7);
    expect(container.textContent).toContain('#3');
    expect(container.textContent).toContain('Merges aaaaaaa into develop — the pull request\'s head');
    expect(container.textContent).not.toContain('The worktree has commits');
    expect(container.querySelector('[data-local-head-differs]')).toBeNull();
  });

  it('falls back to the session\'s base when GitHub did not tell the base branch', async () => {
    current = { ...OPEN, base_ref_name: '' };
    await mount();
    expect(container.textContent).toContain('Merges aaaaaaa into main — the pull request\'s head');
  });

  it('a moved head says to wait for the session, not to Refresh', async () => {
    current = { ...OPEN, head_matches: false };
    await mount();
    expect(container.textContent).toContain('Wait for this worktree\'s session to catch up before merging.');
    expect(container.textContent).not.toContain('Refresh before merging');
  });

  it('reads the list again once when the merge read differs from the row, and not when it matches', async () => {
    const row = { ...BRANCH };
    qc.setQueryData(keys.sessions(), [row]);
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const listCalls = () => spy.mock.calls.filter(([f]) => JSON.stringify(f?.queryKey) === JSON.stringify(keys.sessions())).length;
    current = { ...OPEN, state: 'merged', merge_commit_sha: 'd'.repeat(40) };
    await mount();
    expect(listCalls()).toBe(1);
    // The same read of a row that already agrees leaves the list alone.
    spy.mockClear();
    qc.setQueryData(keys.sessions(), [{ ...BRANCH, branch_pr: { ...BRANCH.branch_pr!, state: 'merged' } }]);
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.merge(7) });
    });
    expect(listCalls()).toBe(0);
  });

  it('warns on its own line when the worktree has commits the pull request does not, and the merge stays pressable', async () => {
    current = { ...OPEN, local_head_differs: true };
    await mount();
    const line = container.querySelector('[data-local-head-differs]');
    expect(line?.textContent).toBe("This worktree's branch is not at the pull request's head.");
    expect(button('Squash and merge').disabled).toBe(false);
  });

  it('does not say it in the Review mode', async () => {
    useAppStore.setState({ appMode: 'review' });
    current = { ...OPEN, local_head_differs: true };
    await mount();
    expect(container.querySelector('[data-local-head-differs]')).not.toBeNull();
  });

  it('merges without Party Snake', async () => {
    await mount();
    apiPost.mockImplementation(async () => {
      current = { ...OPEN, state: 'merged', merge_commit_sha: 'd'.repeat(40) };
      return current;
    });
    await mergeSquash();
    expect(container.textContent).toContain('Merged as ddddddd');
    expect(useAppStore.getState().partySnake).toBeNull();
  });

  it('offers no Delete worktree… while the Setup screen covers Develop, and shows it again when it is ready', async () => {
    const setup = { ready: false } as SetupInfo;
    qc.setQueryData(keys.setup(), setup);
    current = { ...OPEN, state: 'merged', merge_commit_sha: 'd'.repeat(40) };
    await mount();
    expect(container.textContent).toContain('Merged as ddddddd');
    expect(() => button('Delete worktree…')).toThrow();
    act(() => qc.setQueryData(keys.setup(), { ...setup, ready: true }));
    await settle();
    expect(button('Delete worktree…')).toBeTruthy();
  });

  it('offers no Delete worktree… when the mode switched to Review during the merge (no Develop screen to confirm it)', async () => {
    let resolve!: (v: unknown) => void;
    apiPost.mockImplementation(() => new Promise((res) => (resolve = res)));
    await mount();
    await mergeSquash();
    act(() => useAppStore.setState({ appMode: 'review' }));
    current = { ...OPEN, state: 'merged', merge_commit_sha: 'd'.repeat(40) };
    await act(async () => resolve(current));
    await settle();
    expect(container.textContent).toContain('Merged as ddddddd');
    expect(useAppStore.getState().partySnake).toBeNull();
    expect(() => button('Delete worktree…')).toThrow();
    expect(useAppStore.getState().developDeleteRequest).toBeNull();
  });

  it('names the pull request by its own title and head: branch_pr.title and the merge box\'s head', async () => {
    current = { ...OPEN, head_sha: 'e'.repeat(40) };
    await mount();
    const title = container.querySelector('h2, [role="dialog"] header, [role="dialog"]')!.textContent!;
    expect(title).toContain('#3 Add the thing');
    expect(title).toContain('@ eeeeeee');
  });

  it('closes when the branch session has no pull request', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return { ...BRANCH, branch_pr: null };
      if (path === '/api/repos') return [REPO];
      return current;
    });
    await mount();
    expect(useAppStore.getState().mergeSessionId).toBeNull();
  });

  it('closes when the pull request has no head recorded yet', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return { ...BRANCH, branch_pr: { ...BRANCH.branch_pr, head_sha: null } };
      if (path === '/api/repos') return [REPO];
      return current;
    });
    await mount();
    expect(useAppStore.getState().mergeSessionId).toBeNull();
  });

  it('a merged pull request offers Delete worktree…, which asks the screen for its confirmation', async () => {
    current = { ...OPEN, state: 'merged', merge_commit_sha: 'd'.repeat(40) };
    await mount();
    expect(() => button('Delete session…')).toThrow();
    await click(button('Delete worktree…'));
    expect(confirmAction).not.toHaveBeenCalled();
    expect(useAppStore.getState().developDeleteRequest).toBe(7);
    expect(useAppStore.getState().mergeSessionId).toBeNull();
  });

  it('has no Delete worktree… on the default-branch row (the repository\'s clone)', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return BRANCH;
      if (path === '/api/repos') return [{ ...REPO, clone_session_id: 7 }];
      if (path === '/api/sessions/7/merge') return current;
      throw new Error(`unexpected ${path}`);
    });
    current = { ...OPEN, state: 'merged', merge_commit_sha: 'd'.repeat(40) };
    await mount();
    expect(() => button('Delete worktree…')).toThrow();
    expect(() => button('Delete session…')).toThrow();
  });
});

// The store's `mergeRunningFor` (read by `OpenBridge`, which keeps a merging dialog open) follows the merge in flight.
describe('MergeDialog while a merge is running', () => {
  const MERGED: MergeInfo = { ...OPEN, state: 'merged', merge_commit_sha: 'c0ffee0'.padEnd(40, '0') };

  async function startMerge() {
    let resolve!: (v: unknown) => void;
    let reject!: (e: unknown) => void;
    apiPost.mockImplementation(
      () =>
        new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        }),
    );
    await mount();
    await mergeSquash();
    return { resolve, reject };
  }

  afterEach(() => {
    useAppStore.setState({ mergeRunningFor: null, appMode: 'review', selectedSessionId: 7 });
  });

  it('sets the flag for the session while the merge is pending, and clears it when it succeeds', async () => {
    const { resolve } = await startMerge();
    expect(useAppStore.getState().mergeRunningFor).toBe(7);
    current = MERGED;
    await act(async () => resolve(MERGED));
    await settle();
    expect(useAppStore.getState().mergeRunningFor).toBeNull();
  });

  it('clears the flag when the merge fails', async () => {
    const { reject } = await startMerge();
    expect(useAppStore.getState().mergeRunningFor).toBe(7);
    await act(async () => reject(new ApiError(409, 'not mergeable')));
    await settle();
    expect(useAppStore.getState().mergeRunningFor).toBeNull();
  });

  it('clears the flag when the dialog unmounts', async () => {
    await startMerge();
    expect(useAppStore.getState().mergeRunningFor).toBe(7);
    act(() => root.unmount());
    expect(useAppStore.getState().mergeRunningFor).toBeNull();
    root = createRoot(container);
  });

  it('stays what it was opened as when the mode switches during the merge', async () => {
    const { resolve } = await startMerge();
    act(() => useAppStore.setState({ appMode: 'develop' }));
    current = MERGED;
    await act(async () => resolve(MERGED));
    await settle();
    expect(useAppStore.getState().partySnake?.event).toBe('merge');
    expect(button('Delete session…')).toBeTruthy();
    expect(() => button('Delete worktree…')).toThrow();
  });

  it('is kept by a CLI open that selects another session while it merges, and closed by one after it', async () => {
    const { OpenBridge, OPEN_EVENT } = await import('../OpenBridge/OpenBridge');
    const { resetOpenSeqForTest } = await import('../OpenBridge/openSeq');
    resetOpenSeqForTest();
    const { resolve } = await startMerge();
    const get = apiGet.getMockImplementation()!;
    let seq = 0;
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/open') return { opening: false, session_id: 9, seq: ++seq, mode: null };
      if (path.split('?')[0] === '/api/sessions/9') return { ...PR, id: 9 };
      if (path === '/api/sessions') return [];
      return get(path);
    });
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(MergeDialog), createElement(OpenBridge)));
    });
    await settle();
    expect(useAppStore.getState().selectedSessionId).toBe(9);
    expect(useAppStore.getState().mergeSessionId).toBe(7);
    current = MERGED;
    await act(async () => resolve(MERGED));
    await settle();
    await act(async () => {
      window.dispatchEvent(new Event(OPEN_EVENT));
    });
    await settle();
    expect(useAppStore.getState().mergeSessionId).toBeNull();
  });
});
