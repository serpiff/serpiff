// @vitest-environment happy-dom
//
// The pull request actions of the Details panel (Issue #1167, docs/design.md §68): the draft switch and Close / Reopen
// lines above Lock conversation, by state (a branch session's `branch_pr.state`, a `pull_request` session's `pr_state` and `pr_draft`), the permissions from `GET merge`, the confirmation they open and the focus that comes back.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { DetailsInfo, MergeInfo, ReviewersInfo } from '../../api/types';
import { DETAILS_QUIET } from '../../testing/detailsQuiet';
import { forgetDetailsWrites, resetDetailsWrites, useDetailsWrites } from '../../lib/detailsWrites';
import { useAppStore } from '../../store';
import { PrActionDialog } from '../PrActionDialog/PrActionDialog';
import { DetailsPanel } from './DetailsPanel';

vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REVIEWERS: ReviewersInfo = { reviewers: [], viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 };
const DETAILS = { assignees: [], labels: [], milestone: null, ...DETAILS_QUIET, viewer_can_edit: true, viewer_can_create_labels: true, viewer_login: 'noi', poll_interval_secs: 0 } as DetailsInfo;
const MERGE = { state: 'open', is_draft: false, head_sha: 'a'.repeat(40), can_update: true, can_close: true, can_reopen: true } as MergeInfo;

const branchRow = (state: string | null) => ({
  id: 7,
  repo_id: 1,
  kind: { type: 'local_branch', name: 'b' },
  head_sha: 'a'.repeat(40),
  pr_state: null,
  branch_pr: state === null ? null : { number: 5, title: 'T', state, head_sha: 'a'.repeat(40) },
});
const prRow = (prState: string | null, prDraft: boolean | null = false) => ({ id: 7, repo_id: 1, kind: { type: 'pull_request', number: 5 }, head_sha: 'a'.repeat(40), pr_state: prState, pr_draft: prDraft, branch_pr: null });

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let merge: MergeInfo;
let mergeAnswer: Promise<MergeInfo> | null;
// What `GET /api/sessions` answers (a write refreshes the list).
let listRows: unknown[] = [];

async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
async function mount(row: unknown, over: Partial<MergeInfo> = {}, listAfter: unknown = row) {
  merge = { ...MERGE, ...over };
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.details(7), DETAILS);
  qc.setQueryData(keys.reviewers(7), REVIEWERS);
  listRows = [listAfter];
  qc.setQueryData(keys.sessions(), [row]);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement('div', null, createElement(DetailsPanel, { sessionId: 7, shown: true }), createElement(PrActionDialog))));
  });
  await settle();
}
const rows = () => [...container.querySelectorAll<HTMLElement>('[data-pr-action]')].map((r) => r.getAttribute('data-pr-action'));
const rowButton = (action: string) => container.querySelector<HTMLElement>(`[data-pr-action="${action}"] button`)!;
const toastsText = () => useAppStore.getState().toasts.map((t) => `${t.tone}: ${t.text}`);
const merges = () => apiGet.mock.calls.filter(([p]) => p === '/api/sessions/7/merge').length;

beforeEach(() => {
  mergeAnswer = null;
  apiGet.mockReset().mockImplementation(async (path) => {
    if (path === '/api/sessions/7/merge') return mergeAnswer ?? merge;
    if (path === '/api/sessions') return listRows;
    if (path.split('?')[0] === '/api/sessions/7') return { ...prRow('open'), worktree_mode: 'external' };
    throw new Error(`unexpected ${path}`);
  });
  apiPost.mockReset().mockImplementation(async () => merge);
  resetDetailsWrites();
  useAppStore.setState({ prActionRequest: null, language: 'en', toasts: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ prActionRequest: null, language: 'en' });
});

describe('Details pull request actions', () => {
  it('a branch session by branch_pr.state: draft switch then Close for open and draft, Reopen alone for closed, none for merged', async () => {
    const cases: [string, string[], string[]][] = [
      ['open', ['draft', 'close'], ['Convert to draft', 'Close pull request']],
      ['draft', ['ready', 'close'], ['Ready for review', 'Close pull request']],
      ['closed', ['reopen'], ['Reopen pull request']],
      ['merged', [], []],
    ];
    for (const [state, actions, labels] of cases) {
      await mount(branchRow(state));
      expect(rows()).toEqual(actions);
      expect([...container.querySelectorAll('[data-pr-action] button')].map((b) => b.textContent)).toEqual(labels);
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  it('draws nothing, and reads nothing, for a branch with no pull request or a merged one', async () => {
    await mount(branchRow(null));
    expect(rows()).toEqual([]);
    act(() => root.unmount());
    root = createRoot(container);
    await mount(branchRow('merged'));
    expect(rows()).toEqual([]);
    expect(merges()).toBe(0);
  });

  it('a pull_request session takes its draft from pr_draft: Ready for review for a draft, Convert to draft for an open one', async () => {
    // The read of `GET merge` says the opposite: only the list decides the draft; the read gives the permissions.
    await mount(prRow('open', true), { is_draft: false });
    expect(rows()).toEqual(['ready', 'close']);
    act(() => root.unmount());
    root = createRoot(container);
    await mount(prRow('open', false), { is_draft: true });
    expect(rows()).toEqual(['draft', 'close']);
    act(() => root.unmount());
    root = createRoot(container);
    await mount(prRow('open', null));
    expect(rows()).toEqual(['draft', 'close']);
    act(() => root.unmount());
    root = createRoot(container);
    await mount(prRow('closed', true), { state: 'closed', can_reopen: true });
    expect(rows()).toEqual(['reopen']);
  });

  it('a row stored before pr_draft existed (NULL) for a draft: the read that differs reads the list again once, and the lines follow it', async () => {
    // The list still says open with no draft flag; GitHub (the read) says draft, and the server has stored it by the next list read.
    await mount(prRow('open', null), { is_draft: true }, prRow('open', true));
    expect(rows()).toEqual(['ready', 'close']);
    // The list is read once more (the mount reads it once anyway), and its draft state moving reads `GET merge` a second
    // time; that read agrees with the list, so nothing follows.
    const listReads = () => apiGet.mock.calls.filter(([p]) => p === '/api/sessions').length;
    expect(merges()).toBe(2);
    expect(listReads()).toBe(2);
    await settle();
    await settle();
    expect(merges()).toBe(2);
    expect(listReads()).toBe(2);
  });

  it('a read that agrees with the list does not read the list again', async () => {
    await mount(prRow('open', true), { is_draft: true });
    // Only the mount's own read of the list.
    expect(apiGet.mock.calls.filter(([p]) => p === '/api/sessions')).toHaveLength(1);
    expect(merges()).toBe(1);
  });

  it('a pull_request session takes the permissions from the read, and still leaves a stale read of another state alone', async () => {
    await mount(prRow('open', true), { can_update: false });
    expect(rows()).toEqual(['close']);
    act(() => root.unmount());
    root = createRoot(container);
    // The list says draft, the (stale) read says closed with no permissions: nothing is left out.
    await mount(prRow('open', true), { state: 'closed', can_update: false, can_close: false });
    expect(rows()).toEqual(['ready', 'close']);
  });

  it('a branch session ignores the draft and state of a stale cached read (the list decides them)', async () => {
    await mount(branchRow('open'));
    mergeAnswer = new Promise<MergeInfo>(() => {});
    await act(async () => qc.setQueryData(keys.prActions(7), { ...MERGE, state: 'closed', is_draft: true }));
    await settle();
    expect(rows()).toEqual(['draft', 'close']);
  });

  it('a pull_request session: a list that says closed outvotes a cached open draft, and a read of another state leaves no line out', async () => {
    mergeAnswer = new Promise<MergeInfo>(() => {});
    await mount(prRow('closed'));
    await act(async () => qc.setQueryData(keys.prActions(7), { ...MERGE, state: 'open', is_draft: true, can_reopen: false }));
    await settle();
    // Reopen only: the cached read is of the open state (`can_reopen` false while open), so it takes nothing out.
    expect(rows()).toEqual(['reopen']);
    await act(async () => qc.setQueryData(keys.prActions(7), { ...MERGE, state: 'closed', is_draft: false, can_reopen: false }));
    await settle();
    expect(rows()).toEqual([]);
  });

  it('reads again when the list says the state moved (closed outside), and shows Reopen with its fresh permission', async () => {
    await mount(branchRow('open'), { can_reopen: false });
    expect(rows()).toEqual(['draft', 'close']);
    const before = merges();
    merge = { ...MERGE, state: 'closed', can_reopen: true };
    await act(async () => qc.setQueryData(keys.sessions(), [branchRow('closed')]));
    await settle();
    expect(merges() - before).toBe(1);
    expect(rows()).toEqual(['reopen']);
    // The same state again (a list refresh) reads nothing more.
    await act(async () => qc.setQueryData(keys.sessions(), [{ ...branchRow('closed') }]));
    await settle();
    expect(merges() - before).toBe(1);
  });

  it('reads once when it shows, and not again for a re-render', async () => {
    await mount(branchRow('open'));
    expect(merges()).toBe(1);
    await act(async () => qc.setQueryData(keys.sessions(), [{ ...branchRow('open') }]));
    await settle();
    expect(merges()).toBe(1);
  });

  it('shows no line until the read is back, and then only those the permissions allow', async () => {
    let release: (v: MergeInfo) => void = () => {};
    mergeAnswer = new Promise<MergeInfo>((r) => (release = r));
    await mount(branchRow('open'));
    expect(rows()).toEqual([]);
    await act(async () => release({ ...MERGE, can_close: false }));
    await settle();
    expect(rows()).toEqual(['draft']);
    mergeAnswer = null;
    act(() => root.unmount());
    root = createRoot(container);
    await mount(branchRow('open'), { can_update: false });
    expect(rows()).toEqual(['close']);
    act(() => root.unmount());
    root = createRoot(container);
    await mount(branchRow('closed'), { state: 'closed', can_reopen: false });
    expect(rows()).toEqual([]);
  });

  it('sits above Lock conversation, and Close is red while the others are not', async () => {
    await mount(branchRow('open'));
    const lock = container.querySelector('[data-details-section="lock"]')!;
    const actions = container.querySelector('[data-details-section="prActions"]')!;
    expect(actions.compareDocumentPosition(lock) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(rowButton('close').dataset.tone).toBe('danger');
    expect(rowButton('draft').dataset.tone).not.toBe('danger');
    act(() => root.unmount());
    root = createRoot(container);
    await mount(branchRow('closed'));
    expect(rowButton('reopen').dataset.tone).toBe('neutral');
  });

  it('draws no section at all when there is nothing to show (no divider is left under Participants)', async () => {
    await mount(branchRow(null));
    expect(container.querySelector('[data-details-section="prActions"]')).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await mount(branchRow('open'), { can_update: false, can_close: false });
    expect(container.querySelector('[data-details-section="prActions"]')).toBeNull();
  });

  it('a line opens the confirmation for that session and action, sends nothing, and the focus comes back to it when it closes', async () => {
    await mount(branchRow('open'));
    const row = rowButton('draft');
    row.focus();
    await act(async () => row.click());
    expect(useAppStore.getState().prActionRequest).toEqual({ sessionId: 7, action: 'draft' });
    expect(apiPost).not.toHaveBeenCalled();
    await settle();
    const cancel = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!;
    await act(async () => cancel.click());
    await settle();
    expect(useAppStore.getState().prActionRequest).toBeNull();
    expect(document.activeElement).toBe(rowButton('draft'));
  });

  const confirmInDialog = async (label: string) => {
    await settle();
    const confirm = [...document.querySelectorAll('button')].find((b) => b.textContent === label && b.closest('[role="alertdialog"]'))!;
    await act(async () => confirm.click());
    await settle();
  };

  it('keeps the focus on the line when a write turns Close into Reopen (a branch session)', async () => {
    await mount(branchRow('open'));
    const row = rowButton('close');
    row.focus();
    await act(async () => row.click());
    apiPost.mockImplementation(async () => (merge = { ...merge, state: 'closed', can_reopen: true }));
    listRows = [branchRow('closed')];
    await confirmInDialog('Close pull request');
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/7/close', undefined);
    expect(rows()).toEqual(['reopen']);
    expect(rowButton('reopen')).toBe(row);
    expect(document.activeElement).toBe(row);
  });

  it('keeps the focus on the line when a write turns Ready for review into Convert to draft (a pull_request session)', async () => {
    await mount(prRow('open', true), { is_draft: true });
    expect(rows()).toEqual(['ready', 'close']);
    const row = rowButton('ready');
    row.focus();
    await act(async () => row.click());
    apiPost.mockImplementation(async () => (merge = { ...merge, is_draft: false }));
    listRows = [prRow('open', false)];
    await confirmInDialog('Ready for review');
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/7/ready', undefined);
    expect(rows()).toEqual(['draft', 'close']);
    expect(rowButton('draft')).toBe(row);
    expect(document.activeElement).toBe(row);
  });

  it('sends the write on confirming, puts its answer into the read, and reads nothing more', async () => {
    await mount(branchRow('open'));
    apiPost.mockImplementation(async () => (merge = { ...merge, is_draft: true }));
    await act(async () => rowButton('draft').click());
    await settle();
    // The dialog reads the merge box once itself.
    const afterOpen = merges();
    await confirmInDialog('Convert to draft');
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/7/draft', undefined);
    expect(qc.getQueryData(keys.prActions(7))).toMatchObject({ is_draft: true });
    expect(merges()).toBe(afterOpen);
  });

  describe('while the confirmed action goes out in the background', () => {
    const labelOf = (action: string) => rowButton(action).textContent;
    async function confirmClose() {
      await act(async () => rowButton('close').click());
      await confirmInDialog('Close pull request');
    }

    it('says Closing… on the pressed line (dimmed, with a spinner, read out), and both lines ignore clicks', async () => {
      await mount(branchRow('open'));
      apiPost.mockImplementation(() => new Promise<MergeInfo>(() => {}));
      await confirmClose();
      expect(labelOf('close')).toBe('Closing…');
      // The button keeps an accessible name (it gets the focus back when the dialog closes).
      expect(rowButton('close').querySelector('[aria-hidden]')).toBeNull();
      expect(labelOf('draft')).toBe('Convert to draft');
      expect(rowButton('close').getAttribute('aria-disabled')).toBe('true');
      expect(rowButton('draft').getAttribute('aria-disabled')).toBe('true');
      expect(container.querySelector('[data-pr-action="close"] > span[aria-hidden="true"]')).not.toBeNull(); // the spinner
      expect(container.querySelectorAll('[data-pr-action="draft"] > span[aria-hidden="true"]')).toHaveLength(0);
      expect(container.querySelector('[data-details-section="prActions"] [role="status"]')!.textContent).toBe('Closing…');
      await act(async () => rowButton('draft').click());
      await act(async () => rowButton('close').click());
      expect(useAppStore.getState().prActionRequest).toBeNull();
    });

    it('words each of the four, in Japanese too', async () => {
      const cases: [string, () => Promise<void>, string, string][] = [
        ['draft', () => mount(branchRow('open')), 'Convert to draft', 'Converting to draft…'],
        ['ready', () => mount(prRow('open', true), { is_draft: true }), 'Ready for review', 'Marking as ready…'],
        ['reopen', () => mount(branchRow('closed'), { state: 'closed', can_reopen: true }), 'Reopen pull request', 'Reopening…'],
      ];
      for (const [action, mounter, button, text] of cases) {
        await mounter();
        apiPost.mockImplementation(() => new Promise<MergeInfo>(() => {}));
        await act(async () => rowButton(action).click());
        await confirmInDialog(button);
        expect(labelOf(action)).toBe(text);
        resetDetailsWrites();
        act(() => root.unmount());
        root = createRoot(container);
      }
      useAppStore.setState({ language: 'ja' });
      await mount(branchRow('open'));
      await act(async () => rowButton('close').click());
      await confirmInDialog('Pull Requestをクローズする');
      expect(labelOf('close')).toBe('クローズしています…');
    });

    it('keeps saying so until the list has the new state: the line never flips back to Close before it is Reopen', async () => {
      await mount(branchRow('open'));
      apiPost.mockImplementation(async () => (merge = { ...merge, state: 'closed', can_reopen: true }));
      let release: () => void = () => {};
      const gate = new Promise<void>((r) => (release = r));
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/sessions/7/merge') return merge;
        if (path === '/api/sessions') {
          await gate;
          return [branchRow('closed')];
        }
        if (path.split('?')[0] === '/api/sessions/7') return { ...prRow('open'), worktree_mode: 'external' };
        throw new Error(`unexpected ${path}`);
      });
      await confirmClose();
      // The write is answered, the list is still being read: the old list still says open.
      expect(apiPost).toHaveBeenCalledTimes(1);
      expect(labelOf('close')).toBe('Closing…');
      expect(rows()).toEqual(['draft', 'close']);
      await act(async () => release());
      await settle();
      expect(rows()).toEqual(['reopen']);
      expect(labelOf('reopen')).toBe('Reopen pull request');
      expect(rowButton('reopen').getAttribute('aria-disabled')).not.toBe('true');
    });

    it('a failure is the line above the rows with Retry, which sends the same again; the rows are free again', async () => {
      await mount(branchRow('open'));
      apiPost.mockRejectedValueOnce(new ApiError(422, 'nope'));
      await confirmClose();
      const alert = container.querySelector('[data-details-section="prActions"] [role="alert"]')!;
      expect(alert.textContent).toContain('GitHub refused the close: nope');
      expect(labelOf('close')).toBe('Close pull request');
      expect(rowButton('close').getAttribute('aria-disabled')).not.toBe('true');
      expect(toastsText()).toEqual([]);
      const retry = [...alert.querySelectorAll('button')].find((b) => b.textContent === 'Retry')!;
      await act(async () => retry.click());
      await settle();
      expect(apiPost).toHaveBeenCalledTimes(2);
      expect(apiPost).toHaveBeenLastCalledWith('/api/sessions/7/close', undefined);
      expect(container.querySelector('[data-details-section="prActions"] [role="alert"]')).toBeNull();
    });

    it('does not draw a failure of an action the rows no longer offer, and drops it for good', async () => {
      await mount(branchRow('open'));
      apiPost.mockRejectedValueOnce(new ApiError(422, 'nope'));
      await confirmClose();
      const alert = () => container.querySelector('[data-details-section="prActions"] [role="alert"]');
      expect(alert()).not.toBeNull();
      // A refresh of the same state leaves it.
      await act(async () => qc.setQueryData(keys.sessions(), [{ ...branchRow('open') }]));
      await settle();
      expect(alert()).not.toBeNull();
      merge = { ...MERGE, state: 'closed', can_reopen: true };
      await act(async () => qc.setQueryData(keys.sessions(), [branchRow('closed')]));
      await settle();
      expect(rows()).toEqual(['reopen']);
      expect(alert()).toBeNull();
      // Dropped from the store: it does not come back when the state flips back.
      merge = { ...MERGE };
      await act(async () => qc.setQueryData(keys.sessions(), [branchRow('open')]));
      await settle();
      expect(rows()).toEqual(['draft', 'close']);
      expect(alert()).toBeNull();
    });

    it('the list changes first and the failure arrives after: no failure line over Reopen', async () => {
      await mount(branchRow('open'));
      let fail: (e: unknown) => void = () => {};
      apiPost.mockImplementation(() => new Promise<MergeInfo>((_r, rej) => (fail = rej)));
      await confirmClose();
      merge = { ...MERGE, state: 'closed', can_reopen: true };
      listRows = [branchRow('closed')];
      await act(async () => qc.setQueryData(keys.sessions(), [branchRow('closed')]));
      await settle();
      await act(async () => fail(new ApiError(422, 'already closed')));
      await settle();
      expect(rows()).toEqual(['reopen']);
      expect(container.querySelector('[data-details-section="prActions"] [role="alert"]')).toBeNull();
    });

    it('a failed Convert to draft is kept while open, and gone once the list says draft', async () => {
      await mount(branchRow('open'));
      apiPost.mockRejectedValueOnce(new ApiError(500, 'boom'));
      await act(async () => rowButton('draft').click());
      await confirmInDialog('Convert to draft');
      const alert = () => container.querySelector('[data-details-section="prActions"] [role="alert"]');
      expect(alert()).not.toBeNull();
      listRows = [branchRow('draft')];
      await act(async () => qc.setQueryData(keys.sessions(), [branchRow('draft')]));
      await settle();
      expect(rows()).toEqual(['ready', 'close']);
      expect(alert()).toBeNull();
    });

    it('drops a failure from the store when the state changes while the section is not mounted (no rows)', async () => {
      await mount(branchRow('open'));
      apiPost.mockRejectedValueOnce(new ApiError(500, 'boom'));
      await confirmClose();
      expect(useDetailsWrites.getState().failures['7:prActions']).toBeDefined();
      // Merged outside: no rows, so the section is gone.
      await act(async () => qc.setQueryData(keys.sessions(), [branchRow('merged')]));
      await settle();
      expect(container.querySelector('[data-details-section="prActions"]')).toBeNull();
      expect(useDetailsWrites.getState().failures['7:prActions']).toBeUndefined();
    });

    it('shows nothing when the session was deleted during the write', async () => {
      await mount(branchRow('open'));
      let fail: (e: unknown) => void = () => {};
      apiPost.mockImplementation(() => new Promise<MergeInfo>((_r, rej) => (fail = rej)));
      await confirmClose();
      await act(async () => forgetDetailsWrites(7));
      await act(async () => fail(new ApiError(500, 'boom')));
      await settle();
      expect(container.querySelector('[data-details-section="prActions"] [role="alert"]')).toBeNull();
      expect(toastsText()).toEqual([]);
    });

    it('still says Closing… after switching to another session and back', async () => {
      await mount(branchRow('open'));
      apiPost.mockImplementation(() => new Promise<MergeInfo>(() => {}));
      await confirmClose();
      const panel = (id: number) =>
        createElement(QueryClientProvider, { client: qc }, createElement('div', null, createElement(DetailsPanel, { sessionId: id, shown: true }), createElement(PrActionDialog)));
      await act(async () => root.render(panel(8)));
      await settle();
      await act(async () => root.render(panel(7)));
      await settle();
      expect(labelOf('close')).toBe('Closing…');
      expect(rowButton('close').getAttribute('aria-disabled')).toBe('true');
    });

    it('a failure with the section not on screen is a danger toast', async () => {
      qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      qc.setQueryData(keys.details(7), DETAILS);
      qc.setQueryData(keys.reviewers(7), REVIEWERS);
      qc.setQueryData(keys.sessions(), [branchRow('open')]);
      listRows = [branchRow('open')];
      merge = { ...MERGE };
      const panel = (shown: boolean) =>
        createElement(QueryClientProvider, { client: qc }, createElement('div', null, createElement(DetailsPanel, { sessionId: 7, shown }), createElement(PrActionDialog)));
      await act(async () => root.render(panel(true)));
      await settle();
      await act(async () => rowButton('close').click());
      // The panel is no longer the one the sidebar shows by the time the write fails.
      await act(async () => root.render(panel(false)));
      await settle();
      apiPost.mockRejectedValueOnce(new ApiError(500, 'boom'));
      await confirmInDialog('Close pull request');
      await settle();
      expect(toastsText()).toEqual(['danger: Failed to close: boom']);
    });
  });

  it('words the lines in Japanese', async () => {
    useAppStore.setState({ language: 'ja' });
    await mount(branchRow('open'));
    expect([...container.querySelectorAll('[data-pr-action] button')].map((b) => b.textContent)).toEqual(['下書きに戻す', 'Pull Requestをクローズする']);
  });
});
