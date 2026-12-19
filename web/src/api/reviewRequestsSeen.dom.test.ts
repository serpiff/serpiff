// @vitest-environment happy-dom
//
// `useMarkReviewRequestsSeenOnClose` (Issue #532, docs/design.md §34
// 「ダイアログ」): closing the dialog, however it closed, marks the new rows
// as seen — once, from the latest cached data.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys, useMarkReviewRequestsSeenOnClose } from './queries';
import type { ReviewRequestEntry, ReviewRequestsResponse } from './types';

const postSeen = vi.fn<(items: unknown) => Promise<void>>();
// Whether the page is the phone's (`isRemoteMode`, docs/design.md §91); a test sets it.
let remote = false;
vi.mock('../lib/remoteAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/remoteAccess')>()),
  isRemoteMode: () => remote,
}));
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  postReviewRequestsSeen: (items: unknown) => postSeen(items),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WHEN = '2026-10-05T00:00:00Z';
function row(number: number, flags: { new?: boolean; dismissed?: boolean }): ReviewRequestEntry {
  return {
    repo_id: 1,
    owner: 'noi',
    name: 'r',
    number,
    title: `PR ${number}`,
    draft: false,
    updated_at: WHEN,
    author: null,
    session_id: null,
    requested_at: WHEN,
    new: flags.new ?? false,
    dismissed: flags.dismissed ?? false,
  };
}

function Host({ open }: { open: boolean }) {
  useMarkReviewRequestsSeenOnClose(open);
  return null;
}

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;

function setOpen(open: boolean) {
  act(() => root.render(createElement(QueryClientProvider, { client }, createElement(Host, { open }))));
}
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
function seed(items: ReviewRequestEntry[]) {
  client.setQueryData<ReviewRequestsResponse>(keys.reviewRequests(), { items, total: items.length });
}

beforeEach(() => {
  remote = false;
  postSeen.mockReset();
  postSeen.mockResolvedValue();
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useMarkReviewRequestsSeenOnClose', () => {
  it('does nothing on mount or while the dialog stays open', async () => {
    seed([row(1, { new: true })]);
    setOpen(false);
    setOpen(true);
    await flush();
    expect(postSeen).not.toHaveBeenCalled();
  });

  it('on true -> false, POSTs the cached new rows (not the dismissed ones) and clears the dots at once', async () => {
    seed([row(1, { new: true }), row(2, {}), row(3, { new: true, dismissed: true })]);
    setOpen(true);
    // A refetch while it was open added a row: it is included.
    seed([row(1, { new: true }), row(2, {}), row(4, { new: true })]);
    setOpen(false);
    await flush();
    expect(postSeen).toHaveBeenCalledTimes(1);
    expect(postSeen).toHaveBeenCalledWith([
      { owner: 'noi', name: 'r', number: 1, requested_at: WHEN },
      { owner: 'noi', name: 'r', number: 4, requested_at: WHEN },
    ]);
    expect(client.getQueryData<ReviewRequestsResponse>(keys.reviewRequests())!.items.some((i) => i.new)).toBe(false);
  });

  // Issue #1447 (docs/design.md §93): `/api/review-requests/*` is not served over remote access.
  it('sends nothing over remote access, and leaves the dots as they are', async () => {
    remote = true;
    seed([row(1, { new: true })]);
    setOpen(true);
    setOpen(false);
    await flush();
    expect(postSeen).not.toHaveBeenCalled();
    expect(client.getQueryData<ReviewRequestsResponse>(keys.reviewRequests())!.items[0]!.new).toBe(true);
  });

  it('does not call the API when nothing is new', async () => {
    seed([row(1, {}), row(2, { dismissed: true })]);
    setOpen(true);
    setOpen(false);
    await flush();
    expect(postSeen).not.toHaveBeenCalled();
  });

  it('refetches after a failure (the dots come back), without throwing', async () => {
    postSeen.mockRejectedValue(new Error('boom'));
    seed([row(1, { new: true })]);
    setOpen(true);
    setOpen(false);
    await flush();
    expect(client.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(true);
  });

  it('marks again on the next close', async () => {
    seed([row(1, { new: true })]);
    setOpen(true);
    setOpen(false);
    await flush();
    seed([row(2, { new: true })]);
    setOpen(true);
    setOpen(false);
    await flush();
    expect(postSeen).toHaveBeenCalledTimes(2);
  });
});
