// @vitest-environment happy-dom
//
// The Details queries (Issue #1055, docs/design.md §54 「取り直し」): read only while the panel is open, again
// on every open (once, not twice), the timed re-read follows `poll_interval_secs` and stops on a 401 / 403
// (a rate limit goes on), a manual Refresh re-reads an open panel's details and only marks a closed one's,
// and a change writes the answer in and drops the cached candidates.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Query } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import { apiErrorWithCode } from './apiErrorWithCode';
import { keys, useDetails, useRefresh, useRemoveLabels } from './queries';
import type { DetailsInfo } from './types';
import { DETAILS_QUIET } from '../testing/detailsQuiet';

const apiPost = vi.fn<(path: string) => Promise<unknown>>();
const getDetails = vi.fn<(id: number) => Promise<DetailsInfo>>();
const removeLabels = vi.fn<(id: number, names: string[]) => Promise<DetailsInfo>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiPost: (path: string) => apiPost(path),
  getDetails: (id: number) => getDetails(id),
  removeLabels: (id: number, names: string[]) => removeLabels(id, names),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const info = (poll: number, labels: string[] = []): DetailsInfo => ({
  assignees: [],
  labels: labels.map((name) => ({ name, color: 'ffffff', description: null })),
  milestone: null,
  ...DETAILS_QUIET,
  viewer_can_edit: true,
  viewer_can_create_labels: true,
  viewer_login: 'noi',
  poll_interval_secs: poll,
});

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let refresh: ReturnType<typeof useRefresh>;
let remove: ReturnType<typeof useRemoveLabels>;

function Harness({ open }: { open: boolean }) {
  useDetails(7, open);
  const a = useRefresh(7);
  const b = useRemoveLabels(7);
  useEffect(() => {
    refresh = a;
    remove = b;
  });
  return null;
}
async function render(open: boolean) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness, { open })));
  });
  await settle();
}
async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
/** What the observer's `refetchInterval` says for the query as it is now. */
function interval(): number | false | undefined {
  const query = qc.getQueryCache().find({ queryKey: keys.details(7) })!;
  const fn = query.observers[0].options.refetchInterval as (q: Query) => number | false | undefined;
  return fn(query);
}

beforeEach(() => {
  apiPost.mockReset().mockResolvedValue({});
  getDetails.mockReset().mockResolvedValue(info(45));
  removeLabels.mockReset();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useDetails', () => {
  it('reads nothing while the panel is closed, and once when it opens', async () => {
    await render(false);
    expect(getDetails).not.toHaveBeenCalled();
    await render(true);
    expect(getDetails).toHaveBeenCalledTimes(1);
  });

  it('reads again on each open, but only once for a cache a Refresh made stale', async () => {
    await render(true);
    await render(false);
    await act(async () => {
      await refresh.mutateAsync();
    });
    await settle();
    expect(getDetails).toHaveBeenCalledTimes(1); // closed: only marked stale
    expect(qc.getQueryState(keys.details(7))?.isInvalidated).toBe(true);
    await render(true);
    expect(getDetails).toHaveBeenCalledTimes(2); // one GET, not the observer's and the open's
  });

  it('reads again on an open with a fresh cache', async () => {
    await render(true);
    await render(false);
    await render(true);
    expect(getDetails).toHaveBeenCalledTimes(2);
  });

  it('a manual Refresh re-reads an open panel’s details', async () => {
    await render(true);
    getDetails.mockResolvedValue(info(45, ['bug']));
    await act(async () => {
      await refresh.mutateAsync();
    });
    await settle();
    expect(getDetails).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData<DetailsInfo>(keys.details(7))!.labels.map((l) => l.name)).toEqual(['bug']);
  });
});

describe('useDetails polling', () => {
  beforeEach(() => render(true));

  it('re-reads every poll_interval_secs of the response', () => {
    expect(interval()).toBe(45_000);
  });

  it('does not poll when the interval is 0', async () => {
    getDetails.mockResolvedValue(info(0));
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.details(7) });
    });
    expect(interval()).toBe(false);
  });

  it('stops after a 401 or a permission 403', async () => {
    for (const status of [401, 403]) {
      getDetails.mockRejectedValue(new ApiError(status, 'Resource not accessible'));
      await act(async () => {
        await qc.refetchQueries({ queryKey: keys.details(7) });
      });
      expect(interval()).toBe(false);
    }
  });

  it('goes on after a rate-limit 403 or a 502', async () => {
    getDetails.mockRejectedValue(apiErrorWithCode(403, 'API rate limit exceeded', 'rate_limited'));
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.details(7) });
    });
    expect(interval()).toBe(45_000);
    getDetails.mockRejectedValue(new ApiError(502, 'bad gateway'));
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.details(7) });
    });
    expect(interval()).toBe(45_000);
  });
});

describe('a change', () => {
  it('writes the answer in and drops the cached candidates (not another session’s)', async () => {
    await render(true);
    qc.setQueryData(keys.detailsCandidates(7, 'labels', ''), { items: [] });
    qc.setQueryData(keys.detailsCandidates(8, 'labels', ''), { items: [] });
    removeLabels.mockResolvedValue(info(30, ['kept']));
    await act(async () => {
      await remove.mutateAsync(['bug']);
    });
    expect(qc.getQueryData<DetailsInfo>(keys.details(7))!.labels.map((l) => l.name)).toEqual(['kept']);
    expect(qc.getQueryState(keys.detailsCandidates(7, 'labels', ''))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.detailsCandidates(8, 'labels', ''))?.isInvalidated).toBe(false);
  });
});
