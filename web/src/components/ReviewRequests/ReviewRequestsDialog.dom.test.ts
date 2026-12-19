// @vitest-environment happy-dom
//
// `ReviewRequestsDialog` and `ReviewRequestsChip` (Issue #497, docs/design.md
// §34): the heading, the repo groups, and what each row's icon buttons do.
// Issue #532: the new dot, Dismiss / Restore and the folded `Dismissed (K)`.

import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys, useMarkReviewRequestsSeenOnClose } from '../../api/queries';
import { useAppStore } from '../../store';
import type { RepoRecord, RepoSettings, ReviewRequestEntry, ReviewRequestsResponse, SessionRecord } from '../../api/types';
import { ReviewRequestsChip } from './ReviewRequestsChip';
import { Dialog } from '../Dialog/Dialog';
import { ReviewRequestsDialog } from './ReviewRequestsDialog';

let repoList: unknown[] = [];
let sessionList: unknown[] = [];
const apiPost = vi.fn<(path: string, body: unknown) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body: unknown) => Promise<unknown>>();
const putDismissed = vi.fn<(body: unknown) => Promise<void>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiPost: (path: string, body: unknown) => apiPost(path, body),
  apiPut: (path: string, body: unknown) => apiPut(path, body),
  // The headings read the repo list (`useRepoLabels`).
  // A repo's settings are seeded by the tests that need them; an unseeded one never
  // answers, so "not drawn" is checked against a read that stays pending, not against `[]`.
  apiGet: (path: string) =>
    path.endsWith('/settings')
      ? new Promise(() => {})
      : Promise.resolve(path === '/api/repos' ? repoList : path === '/api/sessions' ? sessionList : []),
  putReviewRequestDismissed: (body: unknown) => putDismissed(body),
}));

// Whether the page is the phone's (`isRemoteMode`, docs/design.md §91); a test sets it.
let remote = false;
vi.mock('../../lib/remoteAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/remoteAccess')>()),
  isRemoteMode: () => remote,
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function entry(
  repo_id: number,
  name: string,
  number: number,
  session_id: number | null = null,
  flags: { new?: boolean; dismissed?: boolean } = {},
): ReviewRequestEntry {
  return {
    repo_id,
    owner: 'noi',
    name,
    number,
    title: `PR ${number}`,
    draft: number === 3,
    updated_at: '2026-10-06T00:00:00Z',
    author: null,
    session_id,
    requested_at: '2026-10-05T00:00:00Z',
    new: flags.new ?? false,
    dismissed: flags.dismissed ?? false,
  };
}

const DATA: ReviewRequestsResponse = {
  items: [entry(2, 'b', 9), entry(1, 'a', 5, 77), entry(2, 'b', 3)],
  total: 3,
};

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;
const onClose = vi.fn();
const onOpenSession = vi.fn();

beforeEach(() => {
  repoList = [];
  sessionList = [];
  apiPost.mockReset();
  apiPut.mockReset();
  putDismissed.mockReset();
  onClose.mockReset();
  onOpenSession.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function renderDialog(data: ReviewRequestsResponse | undefined, errorMessage: string | null = null) {
  if (data !== undefined) client.setQueryData(keys.reviewRequests(), data);
  act(() =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(ReviewRequestsDialog, { data, errorMessage, onClose, onOpenSession }),
      ),
    ),
  );
}

/** The dialog fed from the query cache like `App.tsx` does, so a mutation's
 * cache writes reach it. */
function LiveDialog() {
  const { data } = useQuery<ReviewRequestsResponse>({
    queryKey: keys.reviewRequests(),
    queryFn: () => Promise.reject(new Error('not fetched in this test')),
    enabled: false,
  });
  return createElement(ReviewRequestsDialog, { data, errorMessage: null, onClose, onOpenSession });
}

function renderLive(data: ReviewRequestsResponse) {
  client.setQueryData(keys.reviewRequests(), data);
  act(() => root.render(createElement(QueryClientProvider, { client }, createElement(LiveDialog))));
}

/** Waits for a condition inside `act` (the mutations' cache writes follow async steps, so a
 * fixed tick can come first). */
const until = (check: () => void) => act(async () => { await vi.waitFor(check); });

const q = (sel: string) => container.querySelector(sel) as HTMLElement | null;
const button = (label: string) => q(`button[aria-label="${label}"]`) as HTMLButtonElement;
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe('ReviewRequestsDialog', () => {
  it('titles with the count, and "N of TOTAL" when total is larger', () => {
    renderDialog(DATA);
    expect(q('h2')!.textContent).toBe('Review requests (3)');
    renderDialog({ ...DATA, total: 87 });
    expect(q('h2')!.textContent).toBe('Review requests (3 of 87)');
  });

  it('groups by repo with an owner/name heading, repos in order of first appearance', () => {
    renderDialog(DATA);
    const groups = [...container.querySelectorAll('[role="group"]')];
    expect(groups.map((g) => g.firstElementChild!.textContent)).toEqual(['noi/b', 'noi/a']);
    expect(groups[0].textContent).toContain('#9');
    expect(groups[0].textContent).toContain('#3');
    expect(groups[0].textContent).toContain('Draft');
  });

  it('adds the path tail and the full path to headings of same-named repos', async () => {
    const repoRec = (id: number, display_path: string) => ({ id, owner: 'noi', name: 'a', display_path });
    repoList = [repoRec(1, '~/dev/repo/a'), repoRec(2, '~/dev/work/a')];
    renderDialog({ items: [entry(1, 'a', 5), entry(2, 'a', 6)], total: 2 });
    await vi.waitFor(() => expect(container.textContent).toContain('noi/a \u00B7 repo/a'));
    const headings = [...document.querySelectorAll('[id^="review-requests-title-"]')];
    expect(headings.map((e) => e.textContent)).toEqual(['noi/a \u00B7 repo/a', 'noi/a \u00B7 work/a']);
    expect(headings.map((e) => e.getAttribute('title'))).toEqual(['~/dev/repo/a', '~/dev/work/a']);
  });

  it('opens the existing session from a row that has one', () => {
    renderDialog(DATA);
    act(() => button('Open session for pull request #5').click());
    expect(onOpenSession).toHaveBeenCalledWith(77);
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('creates a Managed PR session for a row without one, then opens it', async () => {
    apiPost.mockResolvedValue({ id: 123 });
    renderDialog(DATA);
    act(() => button('Create session for pull request #9').click());
    await flush();
    expect(apiPost).toHaveBeenCalledWith('/api/sessions', { repo_id: 2, kind: { type: 'pull_request', number: 9 } });
    expect(onOpenSession).toHaveBeenCalledWith(123);
  });

  it('is aria-disabled (not disabled) and ignores a second press while creating', async () => {
    let resolve!: (v: unknown) => void;
    apiPost.mockReturnValue(new Promise((r) => (resolve = r)));
    renderDialog(DATA);
    act(() => button('Create session for pull request #9').click());
    await flush();
    const busy = button('Creating session for pull request #9');
    expect(busy.getAttribute('aria-disabled')).toBe('true');
    expect(busy.disabled).toBe(false);
    act(() => busy.click());
    expect(apiPost).toHaveBeenCalledTimes(1);
    resolve({ id: 1 });
    await flush();
  });

  it('opens the existing session named by a 409, and refreshes the lists that carry session_id', async () => {
    apiPost.mockRejectedValue(new ApiError(409, 'exists', 55));
    client.setQueryData(keys.sessions(), []);
    client.setQueryData(keys.reviewRequests(), DATA);
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    renderDialog(DATA);
    act(() => button('Create session for pull request #9').click());
    await flush();
    expect(onOpenSession).toHaveBeenCalledWith(55);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: keys.sessions() });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: keys.reviewRequests() });
  });

  it('keeps a creation pending across close and reopen: still aria-disabled, no second POST', async () => {
    let resolve!: (v: unknown) => void;
    apiPost.mockReturnValue(new Promise((r) => (resolve = r)));
    renderDialog(DATA);
    act(() => button('Create session for pull request #9').click());
    await flush();
    act(() => root.render(null)); // closed
    renderDialog(DATA); // reopened
    const busy = button('Creating session for pull request #9');
    expect(busy.getAttribute('aria-disabled')).toBe('true');
    act(() => busy.click());
    expect(apiPost).toHaveBeenCalledTimes(1);
    resolve({ id: 1 });
    await flush();
    // The pending flag is the mutation cache's, which tells React from its own `setTimeout(0)`
    // batch: one `flush` can land before that, so wait for the label to come back.
    await vi.waitFor(() =>
      expect(button('Create session for pull request #9').getAttribute('aria-disabled')).not.toBe('true'),
    );
  });

  it('blocks the other rows\' Create session while one is creating (Issue #784), but not Open / Dismiss', async () => {
    let resolve!: (v: unknown) => void;
    apiPost.mockReturnValue(new Promise((r) => (resolve = r)));
    renderDialog(DATA);
    act(() => button('Create session for pull request #9').click());
    await flush();
    const other = button('Create session for pull request #3');
    expect(other.getAttribute('aria-disabled')).toBe('true');
    expect(other.disabled).toBe(false);
    expect(other.title).toBe('Another session is being created');
    // The creating row keeps its own label.
    expect(button('Creating session for pull request #9').title).toBe('Creating session…');
    act(() => other.click());
    expect(apiPost).toHaveBeenCalledTimes(1);
    // Open session and Dismiss still work.
    act(() => button('Open session for pull request #5').click());
    expect(onOpenSession).toHaveBeenCalledWith(77);
    putDismissed.mockResolvedValue(undefined);
    act(() => button('Dismiss pull request #5').click());
    await until(() => expect(putDismissed).toHaveBeenCalledTimes(1));
    resolve({ id: 1 });
    await flush();
    await vi.waitFor(() =>
      expect(button('Create session for pull request #3').getAttribute('aria-disabled')).not.toBe('true'),
    );
    expect(button('Create session for pull request #3').title).toBe('Create session');
  });

  it('handles two presses in one act with one POST, even before React re-rendered', async () => {
    apiPost.mockReturnValue(new Promise(() => {}));
    renderDialog(DATA);
    const first = button('Create session for pull request #9');
    const second = button('Create session for pull request #3');
    act(() => {
      first.click();
      second.click();
    });
    await flush();
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it('frees the other rows again when the creation fails', async () => {
    let reject!: (e: Error) => void;
    apiPost.mockReturnValue(new Promise((_, rj) => (reject = rj)));
    renderDialog(DATA);
    act(() => button('Create session for pull request #9').click());
    await flush();
    expect(button('Create session for pull request #3').getAttribute('aria-disabled')).toBe('true');
    reject(new Error('boom'));
    await flush();
    await vi.waitFor(() =>
      expect(button('Create session for pull request #3').getAttribute('aria-disabled')).not.toBe('true'),
    );
    expect(button('Create session for pull request #3').title).toBe('Create session');
  });

  it('gives focus back to the dialog when the focused row vanishes on a refetch', () => {
    renderDialog(DATA);
    const create = button('Create session for pull request #9');
    create.focus();
    expect(document.activeElement).toBe(create);
    renderDialog({ items: DATA.items.filter((i) => i.number !== 9), total: 2 });
    expect(document.activeElement).toBe(q('[role="dialog"]'));
  });

  it('does not pull the focus into the frame on a refetch while a dialog above it is open', () => {
    renderDialog(DATA);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const above = createRoot(host);
    act(() => above.render(createElement(Dialog, { title: 'above', onClose: () => {} })));
    (document.activeElement as HTMLElement).blur();
    renderDialog({ items: DATA.items.filter((i) => i.number !== 9), total: 2 });
    expect(document.activeElement).not.toBe(q('[role="dialog"]'));
    act(() => above.unmount());
    host.remove();
  });

  it('keeps focus where it is when nothing vanished', () => {
    renderDialog(DATA);
    const create = button('Create session for pull request #3');
    create.focus();
    renderDialog({ ...DATA });
    expect(document.activeElement).toBe(create);
  });

  it('shows another failure under the row', async () => {
    apiPost.mockRejectedValue(new Error('boom'));
    renderDialog(DATA);
    act(() => button('Create session for pull request #9').click());
    await flush();
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(q('[role="alert"]')!.textContent).toBe('Failed to create session: boom');
  });

  it('toasts a failure that comes after the dialog was closed, and shows no toast on success', async () => {
    useAppStore.setState({ toasts: [] });
    let reject!: (e: Error) => void;
    apiPost.mockReturnValue(new Promise((_, rj) => (reject = rj)));
    renderDialog(DATA);
    act(() => button('Create session for pull request #9').click());
    await flush();
    act(() => root.render(null)); // closed
    reject(new Error('boom'));
    await flush();
    const toasts = useAppStore.getState().toasts;
    expect(toasts.map((t) => [t.text, t.tone])).toEqual([['Failed to create session: boom', 'danger']]);

    useAppStore.setState({ toasts: [] });
    apiPost.mockResolvedValue({ id: 5 });
    renderDialog(DATA);
    act(() => button('Create session for pull request #3').click());
    await flush();
    act(() => root.render(null));
    await flush();
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('shows a failure under the row, not as a toast, while the row is there', async () => {
    useAppStore.setState({ toasts: [] });
    apiPost.mockRejectedValue(new Error('boom'));
    renderDialog(DATA);
    act(() => button('Create session for pull request #9').click());
    await flush();
    expect(q('[role="alert"]')!.textContent).toBe('Failed to create session: boom');
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('says why when there is no value and the load failed, and while loading', () => {
    renderDialog(undefined, 'GitHub said no');
    expect(q('[role="status"]')!.textContent).toBe("Couldn't load review requests: GitHub said no");
    renderDialog(undefined);
    expect(q('[role="status"]')!.textContent).toBe('Loading review requests…');
  });

  it('closes on Escape and on a backdrop click, not on a click inside', () => {
    renderDialog(DATA);
    act(() => q('[role="dialog"]')!.click());
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    // A press that started inside and ends on the backdrop does not close (§48); one on the backdrop does.
    const backdrop = q('[role="dialog"]')!.parentElement as HTMLElement;
    act(() => {
      q('[role="dialog"]')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe('ReviewRequestsDialog: Dismiss and new (Issue #532)', () => {
  const NEW_DATA: ReviewRequestsResponse = {
    items: [
      entry(1, 'a', 5, null, { new: true }),
      entry(1, 'a', 4),
      entry(1, 'a', 3, 8, { dismissed: true }),
      entry(2, 'b', 2, null, { dismissed: true }),
    ],
    total: 4,
  };
  const dots = () => container.querySelectorAll('[data-testid="new-dot"]').length;
  const fold = () => q('button[aria-expanded]') as HTMLButtonElement;

  it('counts the heading without the dismissed rows, keeping "of total"', () => {
    renderDialog(NEW_DATA);
    expect(q('h2')!.textContent).toBe('Review requests (2)');
    renderDialog({ ...NEW_DATA, total: 87 });
    expect(q('h2')!.textContent).toBe('Review requests (2 of 87)');
  });

  it('puts a dot on a new row only', () => {
    renderDialog(NEW_DATA);
    expect(dots()).toBe(1);
    // The dot shares a box with the avatar (an img or the aria-hidden placeholder).
    const box = q('[data-testid="new-dot"]')!.parentElement!;
    expect(box.querySelector('img, span[aria-hidden="true"]')).not.toBeNull();
  });

  it('keeps the dismissed rows folded by default, and opens and closes them', () => {
    renderDialog(NEW_DATA);
    expect(fold().textContent).toContain('Dismissed (2)');
    expect(fold().getAttribute('aria-expanded')).toBe('false');
    expect(q('button[aria-label="Restore pull request #3"]')).toBeNull();
    act(() => fold().click());
    expect(fold().getAttribute('aria-expanded')).toBe('true');
    // Grouped by repo again inside; Open / Create still work and the second button is Restore.
    expect([...container.querySelectorAll('[role="group"]')].map((g) => g.firstElementChild!.textContent)).toEqual([
      'noi/a',
      'noi/a',
      'noi/b',
    ]);
    expect(button('Restore pull request #3').title).toBe('Restore');
    expect(button('Open session for pull request #3')).not.toBeNull();
    expect(button('Create session for pull request #2')).not.toBeNull();
    act(() => fold().click());
    expect(q('button[aria-label="Restore pull request #3"]')).toBeNull();
  });

  it('forgets the fold when the dialog is closed and opened again', () => {
    renderDialog(NEW_DATA);
    act(() => fold().click());
    act(() => root.render(null));
    renderDialog(NEW_DATA);
    expect(fold().getAttribute('aria-expanded')).toBe('false');
  });

  it('says there is nothing, above the Dismissed fold, when every row is dismissed', () => {
    renderDialog({ items: [entry(1, 'a', 3, null, { dismissed: true })], total: 1 });
    expect(q('h2')!.textContent).toBe('Review requests (0)');
    expect(q('[role="status"]')!.textContent).toBe('No review requests.');
    expect(fold().textContent).toContain('Dismissed (1)');
  });

  it('draws no Dismissed section when nothing is dismissed', () => {
    renderDialog(DATA);
    expect(q('button[aria-expanded]')).toBeNull();
  });

  it('Dismiss: PUTs, moves the row under Dismissed at once and clears its dot', async () => {
    let resolve!: () => void;
    putDismissed.mockReturnValue(new Promise<void>((r) => (resolve = r)));
    renderLive(NEW_DATA);
    expect(button('Dismiss pull request #5').title).toBe('Dismiss');
    act(() => button('Dismiss pull request #5').click());
    // The cache rewrite follows `cancelQueries` (async) and React renders it in a later batch.
    await until(() => expect(q('h2')!.textContent).toBe('Review requests (1)'));
    expect(putDismissed).toHaveBeenCalledWith({
      owner: 'noi',
      name: 'a',
      number: 5,
      requested_at: '2026-10-05T00:00:00Z',
      dismissed: true,
    });
    expect(q('button[aria-label="Dismiss pull request #5"]')).toBeNull();
    expect(fold().textContent).toContain('Dismissed (3)');
    expect(dots()).toBe(0);
    resolve();
    await until(() => expect(client.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(true));
  });

  it('Restore: PUTs dismissed false and moves the row back (not new)', async () => {
    putDismissed.mockResolvedValue();
    renderLive(NEW_DATA);
    act(() => fold().click());
    act(() => button('Restore pull request #3').click());
    await until(() => expect(q('h2')!.textContent).toBe('Review requests (3)'));
    expect(putDismissed).toHaveBeenCalledWith(expect.objectContaining({ number: 3, dismissed: false }));
    expect(dots()).toBe(1);
  });

  it('puts the row back and says why when Dismiss fails', async () => {
    putDismissed.mockRejectedValue(new Error('boom'));
    renderLive(NEW_DATA);
    act(() => button('Dismiss pull request #5').click());
    // Last step of the round trip: the optimistic change, the rollback, then the message.
    await until(() => expect(q('[role="alert"]')!.textContent).toBe('Failed to dismiss: boom'));
    expect(q('h2')!.textContent).toBe('Review requests (2)');
    expect(button('Dismiss pull request #5')).not.toBeNull();
    expect(dots()).toBe(1);
  });

  it('says "Failed to restore" when Restore fails, and clears the message on the next try', async () => {
    putDismissed.mockRejectedValueOnce(new Error('boom'));
    renderLive(NEW_DATA);
    act(() => fold().click());
    act(() => button('Restore pull request #3').click());
    await until(() => expect(q('[role="alert"]')!.textContent).toBe('Failed to restore: boom'));
    putDismissed.mockResolvedValue();
    act(() => button('Restore pull request #3').click());
    await until(() => expect(q('h2')!.textContent).toBe('Review requests (3)'));
    expect(q('[role="alert"]')).toBeNull();
  });

  it('keeps two overlapping Dismisses, and one failure undoes only its own row', async () => {
    let rejectFirst!: (e: Error) => void;
    putDismissed.mockReturnValueOnce(new Promise<void>((_, rj) => (rejectFirst = rj)));
    putDismissed.mockResolvedValueOnce();
    renderLive(NEW_DATA);
    act(() => button('Dismiss pull request #5').click());
    act(() => button('Dismiss pull request #4').click());
    await until(() => expect(q('h2')!.textContent).toBe('Review requests (0)'));
    rejectFirst(new Error('boom'));
    await until(() => expect(q('h2')!.textContent).toBe('Review requests (1)'));
    expect(button('Dismiss pull request #5')).not.toBeNull();
    expect(q('button[aria-label="Dismiss pull request #4"]')).toBeNull();
  });
});

describe('ReviewRequestsDialog: focus, toast, a11y (Issue #532)', () => {
  const ROWS: ReviewRequestsResponse = {
    items: [
      entry(1, 'a', 6, null, { new: true }),
      entry(1, 'a', 5),
      entry(1, 'a', 4),
      entry(1, 'a', 3, null, { dismissed: true }),
      entry(1, 'a', 2, null, { dismissed: true }),
    ],
    total: 5,
  };
  const fold = () => q('button[aria-expanded]') as HTMLButtonElement;

  it('Dismiss moves focus to the next row\'s Dismiss, else the previous row\'s', async () => {
    putDismissed.mockResolvedValue();
    renderLive(ROWS);
    act(() => button('Dismiss pull request #5').click());
    await until(() => expect(q('h2')!.textContent).toBe('Review requests (2)'));
    expect(document.activeElement).toBe(button('Dismiss pull request #4'));
    act(() => button('Dismiss pull request #4').click());
    await until(() => expect(q('h2')!.textContent).toBe('Review requests (1)'));
    expect(document.activeElement).toBe(button('Dismiss pull request #6'));
  });

  it('Dismiss of the last active row focuses the Dismissed fold button', async () => {
    putDismissed.mockResolvedValue();
    renderLive({ items: [entry(1, 'a', 6)], total: 1 });
    button('Dismiss pull request #6').focus();
    act(() => button('Dismiss pull request #6').click());
    // The fold button appears with the optimistic change; focus follows in the same commit.
    await until(() => expect(q('button[aria-expanded]')).not.toBeNull());
    expect(document.activeElement).toBe(fold());
  });

  it('Restore moves focus to the next row\'s Restore, else the previous; the last one leaves it to the dialog', async () => {
    putDismissed.mockResolvedValue();
    renderLive(ROWS);
    act(() => fold().click());
    act(() => button('Restore pull request #3').click());
    await until(() => expect(q('h2')!.textContent).toBe('Review requests (4)'));
    expect(document.activeElement).toBe(button('Restore pull request #2'));
    button('Restore pull request #2').focus();
    act(() => button('Restore pull request #2').click());
    await until(() => expect(q('h2')!.textContent).toBe('Review requests (5)'));
    expect(document.activeElement).toBe(q('[role="dialog"]'));
  });

  it('toasts a failed Dismiss that settles after the dialog was closed', async () => {
    useAppStore.setState({ toasts: [] });
    let reject!: (e: Error) => void;
    putDismissed.mockReturnValue(new Promise<void>((_, rj) => (reject = rj)));
    renderLive(ROWS);
    act(() => button('Dismiss pull request #5').click());
    await until(() => expect(putDismissed).toHaveBeenCalled());
    act(() => root.render(null)); // closed
    reject(new Error('boom'));
    await until(() =>
      expect(useAppStore.getState().toasts.map((t) => [t.text, t.tone])).toEqual([['Failed to dismiss: boom', 'danger']]),
    );
  });

  it('toasts a failed Restore after close with the restore wording; no toast while the dialog is there', async () => {
    useAppStore.setState({ toasts: [] });
    putDismissed.mockRejectedValue(new Error('boom'));
    renderLive(ROWS);
    act(() => fold().click());
    act(() => button('Restore pull request #3').click());
    await until(() => expect(q('[role="alert"]')!.textContent).toBe('Failed to restore: boom'));
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('ignores key repeat on Dismiss / Restore, not a first press', () => {
    renderDialog(ROWS);
    const press = (repeat: boolean) => {
      const ev = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true });
      button('Dismiss pull request #5').dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    expect(press(true)).toBe(true);
    expect(press(false)).toBe(false);
  });

  it('leaves focus on the neighbour when a failed Dismiss rolls back', async () => {
    putDismissed.mockRejectedValue(new Error('boom'));
    renderLive(ROWS);
    act(() => button('Dismiss pull request #5').click());
    await until(() => expect(q('[role="alert"]')!.textContent).toBe('Failed to dismiss: boom'));
    expect(document.activeElement).toBe(button('Dismiss pull request #4'));
  });

  it('gives the new dot a screen-reader "New" and the fold button aria-controls', () => {
    renderDialog(ROWS);
    expect(q('[data-testid="new-dot"]')!.textContent).toBe('New');
    const id = fold().getAttribute('aria-controls')!;
    expect(container.querySelector(`#${id}`)).not.toBeNull();
  });
});

describe('ReviewRequestsChip', () => {
  const onClick = vi.fn();
  function renderChip(count: number | undefined, newCount = 0) {
    act(() => root.render(createElement(ReviewRequestsChip, { count, newCount, open: false, onClick })));
  }

  it('renders nothing while there is no value', () => {
    renderChip(undefined);
    expect(q('button')).toBeNull();
  });

  it('with new rows: red dot, jump, and says how many are new', () => {
    renderChip(3, 2);
    expect(q('button')!.getAttribute('aria-label')).toBe('3 review requests, 2 new');
    expect(q('button')!.getAttribute('title')).toBe('3 review requests, 2 new');
    expect(q('button')!.className).toMatch(/chipDot/);
    expect(q('button')!.className).toMatch(/chipJump/);
    expect(q('button')!.textContent).toBe('3');
  });

  it('with none new: same fill, no dot and no jump', () => {
    renderChip(3, 0);
    expect(q('button')!.getAttribute('aria-label')).toBe('3 review requests');
    expect(q('button')!.className).not.toMatch(/chipDot|chipJump|chipEmpty/);
  });

  it('at 0: grey, still, `0`, and still opens the dialog', () => {
    onClick.mockReset();
    renderChip(0);
    const chip = q('button')!;
    expect(chip.textContent).toBe('0');
    expect(chip.getAttribute('aria-label')).toBe('No review requests');
    expect(chip.getAttribute('title')).toBe('No review requests');
    expect(chip.className).toMatch(/chipEmpty/);
    expect(chip.className).not.toMatch(/chipDot|chipJump/);
    act(() => chip.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('shows the count with the (s) label, and opens on click', () => {
    onClick.mockReset();
    renderChip(2);
    const chip = q('button')!;
    expect(chip.textContent).toBe('2');
    expect(chip.getAttribute('aria-label')).toBe('2 review requests');
    act(() => chip.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe('ReviewRequestsDialog on the shared Dialog (docs/design.md §48)', () => {
  it('ignores Escape during IME composition', () => {
    renderDialog(DATA);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps Tab inside the dialog (new: it had no trap)', () => {
    renderDialog(DATA);
    (document.activeElement as HTMLElement).blur();
    const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => void document.dispatchEvent(e));
    expect(e.defaultPrevented).toBe(true);
    expect(q('[role="dialog"]')!.contains(document.activeElement)).toBe(true);
  });

  it('keeps keys from the page behind it, Cmd / Ctrl ones too', () => {
    const seen = vi.fn();
    document.body.addEventListener('keydown', seen);
    renderDialog(DATA);
    const target = q('[role="dialog"]')!.querySelector('button')!;
    act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', metaKey: true, bubbles: true })));
    document.body.removeEventListener('keydown', seen);
    expect(seen).not.toHaveBeenCalled();
  });
});

// Issue #999 (docs/design.md §45「見つけやすくする」): the checkboxes at the bottom, 
describe('ReviewRequestsDialog: create a session when my review is requested', () => {
  const repoSettings = (auto: boolean): RepoSettings => ({
    viewed_patterns: '',
    viewed_patterns_auto: false,
    viewed_patterns_confirm: true,
    max_managed_worktrees: null,
    auto_review_sessions: auto,
    auto_review_sessions_since: auto ? '2026-10-01T00:00:00Z' : null,
  });
  const box = (label: string) =>
    [...container.querySelectorAll('label')].find((l) => l.textContent === label)?.querySelector('input') as HTMLInputElement | undefined;

  // Three registered repos; `a` was opened most recently (it has a session), then `b` (registered later
  // than `c`): the session list's order is a, b, c. Only `a` and `b` have rows in `DATA`.
  const repo = (id: number, name: string, created_at: string) =>
    ({ id, owner: 'noi', name, created_at, path: `/dev/${name}`, display_path: `~/dev/${name}`, setup_script: null }) as unknown as RepoRecord;
  const REPOS = [repo(1, 'a', '2026-01-01T00:00:00Z'), repo(2, 'b', '2026-03-01T00:00:00Z'), repo(3, 'c', '2026-02-01T00:00:00Z')];
  const SESSIONS = [{ id: 7, repo_id: 1, last_opened_at: '2026-10-01T00:00:00Z' }] as unknown as SessionRecord[];

  beforeEach(() => {
    repoList = REPOS;
    sessionList = SESSIONS;
    client.setQueryData(keys.repos(), REPOS);
    client.setQueryData(keys.sessions(), SESSIONS);
  });

  function seed(settings: Record<number, RepoSettings>) {
    for (const [id, st] of Object.entries(settings)) client.setQueryData(keys.repoSettings(Number(id)), st);
  }

  it('drawn on a local page, not on a .ts.net host', async () => {
    seed({ 1: repoSettings(false), 2: repoSettings(false), 3: repoSettings(false) });
    renderDialog(DATA);
    await flush();
    expect(container.textContent).toContain('Create a session when my review is requested');
    act(() => root.unmount());
    root = createRoot(container);
    remote = true;
    try {
      renderDialog(DATA);
      await flush();
      expect(container.textContent).not.toContain('Create a session when my review is requested');
    } finally {
      remote = false;
    }
  });

  it('lists every registered repo (with or without a request, enabled ones too) in the session list\'s order, with the note', () => {
    seed({ 1: repoSettings(true), 2: repoSettings(false), 3: repoSettings(false) });
    renderDialog(DATA);
    expect(container.textContent).toContain('Create a session when my review is requested');
    const labels = [...container.querySelectorAll('label')].map((l) => l.textContent);
    expect(labels).toEqual(['noi/a', 'noi/b', 'noi/c']);
    expect(box('noi/a')!.checked).toBe(true);
    expect(box('noi/b')!.checked).toBe(false);
    expect(container.textContent).toContain('Prepares a free managed worktree');
    // The note describes every box.
    const hintId = container.querySelector('input[type="checkbox"]')!.getAttribute('aria-describedby')!;
    expect(document.getElementById(hintId)!.textContent).toContain('Prepares a free managed worktree');
  });

  it('shows the section under "No review requests." too', () => {
    seed({ 1: repoSettings(false), 2: repoSettings(false), 3: repoSettings(true) });
    renderDialog({ items: [], total: 0 });
    expect(container.textContent).toContain('No review requests.');
    expect(container.textContent).toContain('Create a session when my review is requested');
    expect(box('noi/c')!.checked).toBe(true);
    expect([...container.querySelectorAll('label')].map((l) => l.textContent)).toEqual(['noi/a', 'noi/b', 'noi/c']);
  });

  it('leaves out a repo whose settings are not known', async () => {
    seed({ 1: repoSettings(false) });
    renderDialog(DATA);
    await flush();
    expect(box('noi/a')).toBeDefined();
    expect(box('noi/b')).toBeUndefined();
  });

  it('a press sends only auto_review_sessions, with the box disabled while it is in flight', async () => {
    seed({ 1: repoSettings(false), 2: repoSettings(false) });
    let resolve!: (v: unknown) => void;
    apiPut.mockReturnValue(new Promise((r) => (resolve = r)));
    renderDialog(DATA);
    await act(async () => box('noi/a')!.click());
    expect(apiPut).toHaveBeenCalledWith('/api/repos/1/settings', { auto_review_sessions: true });
    await flush();
    expect(box('noi/a')!.disabled).toBe(true);
    expect(box('noi/a')!.checked).toBe(true);
    expect(box('noi/b')!.disabled).toBe(false);
    await act(async () => resolve(repoSettings(true)));
    await flush();
    expect(box('noi/a')!.disabled).toBe(false);
    expect(box('noi/a')!.checked).toBe(true);
  });

  it('puts the box back and says why when saving fails', async () => {
    seed({ 1: repoSettings(false), 2: repoSettings(false) });
    apiPut.mockRejectedValue(new Error('boom'));
    renderDialog(DATA);
    act(() => box('noi/a')!.click());
    await flush();
    expect(box('noi/a')!.checked).toBe(false);
    expect(box('noi/a')!.disabled).toBe(false);
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('Failed to save: boom');
  });

  it('toasts a failure that comes after the dialog was closed', async () => {
    seed({ 1: repoSettings(false), 2: repoSettings(false) });
    let reject!: (e: Error) => void;
    apiPut.mockReturnValue(new Promise((_, r) => (reject = r)));
    useAppStore.setState({ toasts: [] });
    renderDialog(DATA);
    await act(async () => box('noi/a')!.click());
    act(() => root.render(createElement(QueryClientProvider, { client })));
    await act(async () => reject(new Error('boom')));
    await flush();
    expect(useAppStore.getState().toasts.map((x) => x.text)).toContain('Failed to save: boom');
  });

  it('reads the settings again after a failed save (the canceled read would not run by itself)', async () => {
    seed({ 1: repoSettings(false), 2: repoSettings(false) });
    apiPut.mockRejectedValue(new Error('boom'));
    renderDialog(DATA);
    const spy = vi.spyOn(client, 'invalidateQueries');
    await act(async () => box('noi/a')!.click());
    await flush();
    expect(spy).toHaveBeenCalledWith({ queryKey: keys.repoSettings(1) });
  });
});

// Issue #1447 (docs/design.md §93): the dialog on the narrow screen and over remote access.
describe('ReviewRequestsDialog: the narrow screen and remote access', () => {
  const settings: RepoSettings = {
    viewed_patterns: '',
    viewed_patterns_auto: false,
    viewed_patterns_confirm: true,
    max_managed_worktrees: null,
    auto_review_sessions: false,
    auto_review_sessions_since: null,
  };
  const REPOS = [1, 2].map((id) => ({ id, owner: 'noi', name: id === 1 ? 'a' : 'b', created_at: '2026-01-01T00:00:00Z', path: '/x', display_path: '~/x', setup_script: null }) as unknown as RepoRecord);

  beforeEach(() => {
    repoList = REPOS;
    client.setQueryData(keys.repos(), REPOS);
    client.setQueryData(keys.sessions(), []);
    for (const r of REPOS) client.setQueryData(keys.repoSettings(r.id), settings);
  });
  afterEach(() => {
    remote = false;
    useAppStore.setState({ windowWidth: 1200 });
  });

  const autoSection = () => container.textContent!.includes('Create a session when my review is requested');
  const dismissButtons = () => container.querySelectorAll('button[data-row-toggle]').length;

  it('wide: has the auto-create checkboxes and Dismiss', () => {
    renderDialog(DATA);
    expect(autoSection()).toBe(true);
    expect(dismissButtons()).toBe(3);
  });

  it('narrow: hides the auto-create checkboxes, keeps Dismiss and the row buttons', () => {
    useAppStore.setState({ windowWidth: 390 });
    renderDialog(DATA);
    expect(autoSection()).toBe(false);
    expect(dismissButtons()).toBe(3);
    expect(button('Create session for pull request #9')).not.toBeNull();
  });

  it('remote: hides Dismiss (and Restore), keeps Create and Open session', () => {
    remote = true;
    useAppStore.setState({ windowWidth: 390 });
    renderDialog({ items: [...DATA.items, entry(1, 'a', 6, null, { dismissed: true })], total: 4 });
    expect(dismissButtons()).toBe(0);
    expect(button('Create session for pull request #9')).not.toBeNull();
    expect(button('Open session for pull request #5')).not.toBeNull();
  });

  it('remote: has no folded Dismissed list (nothing there could be restored)', () => {
    remote = true;
    renderDialog({ items: [...DATA.items, entry(1, 'a', 6, null, { dismissed: true })], total: 4 });
    expect(container.textContent).not.toContain('Dismissed (1)');
    remote = false;
    renderDialog({ items: [...DATA.items, entry(1, 'a', 6, null, { dismissed: true })], total: 4 });
    expect(container.textContent).toContain('Dismissed (1)');
  });
});

describe('over a remote connection (docs/design.md §94)', () => {
  const WITH_NEW: ReviewRequestsResponse = {
    items: [entry(2, 'b', 9, null, { new: true }), entry(1, 'a', 5, 77), entry(2, 'b', 3, null, { dismissed: true })],
    total: 3,
  };
  function Closer({ open }: { open: boolean }) {
    useMarkReviewRequestsSeenOnClose(open);
    return null;
  }
  const closeOnce = async () => {
    client.setQueryData(keys.reviewRequests(), WITH_NEW);
    const render = (open: boolean) => act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(Closer, { open }))));
    await render(true);
    await render(false);
  };

  it('on a local page: Create, Dismiss, the Dismissed section, and the seen send are there', async () => {
    useAppStore.setState({ windowWidth: 1920 });
    renderDialog(WITH_NEW);
    expect(button('Create session for pull request #9')).not.toBeNull();
    expect(button('Dismiss pull request #9')).not.toBeNull();
    expect(container.textContent).toContain('Dismissed (1)');
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await closeOnce();
      expect(fetchMock.mock.calls.map((c) => String((c as unknown[])[0]))).toContain('/api/review-requests/seen');
      expect(client.getMutationCache().getAll().length).toBeGreaterThan(0);
    } finally {
      remote = false;
      vi.unstubAllGlobals();
    }
  });

  it('remote: Create stays (a PR session, §94); no Dismiss / Restore, no Dismissed section, no auto-create, no seen send; an existing session still opens', async () => {
    remote = true;
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      renderDialog(WITH_NEW);
      expect(button('Create session for pull request #9')).not.toBeNull();
      expect(button('Dismiss pull request #9')).toBeNull();
      expect(container.textContent).not.toContain('Dismissed (');
      expect(q('[aria-labelledby="review-requests-auto"]')).toBeNull();
      act(() => button('Open session for pull request #5').click());
      expect(onOpenSession).toHaveBeenCalledWith(77);
      await closeOnce();
      // Not even attempted (the request would be refused locally, so the mutation itself is what is checked).
      expect(client.getMutationCache().getAll()).toHaveLength(0);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      remote = false;
      vi.unstubAllGlobals();
    }
  });
});
