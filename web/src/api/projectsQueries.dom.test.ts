// @vitest-environment happy-dom
//
// The Projects queries (Issue #1056, docs/design.md §55 「取り直し」): read only while the panel is open, again
// on each open, polled by `poll_interval_secs` (a 401 / 403 stops it, a rate limit goes on), dropped by a
// manual Refresh; a write writes its answer in and drops the cached project candidates; a failed write (a 422
// included) re-reads the list; overlapping writes refetch once after the last. `parseErrorBody` carries `code`
// and `token_source` of a 403 `project_scope`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Query } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, parseErrorBody } from './client';
import { apiErrorWithCode } from './apiErrorWithCode';
import { keys, useDetailsProjects, useRefresh, useRemoveFromProjects, useSetProjectStatus } from './queries';
import type { DetailsProjectsInfo } from './types';

const apiPost = vi.fn<(path: string) => Promise<unknown>>();
const getDetailsProjects = vi.fn<(id: number) => Promise<DetailsProjectsInfo>>();
const removeFromProjects = vi.fn<(id: number, items: Array<{ project_id: string; item_id: string }>) => Promise<DetailsProjectsInfo>>();
const setProjectStatus = vi.fn<(id: number) => Promise<DetailsProjectsInfo>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiPost: (path: string) => apiPost(path),
  getDetailsProjects: (id: number) => getDetailsProjects(id),
  removeFromProjects: (id: number, items: Array<{ project_id: string; item_id: string }>) => removeFromProjects(id, items),
  setProjectStatus: (id: number) => setProjectStatus(id),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const info = (poll: number, titles: string[] = []): DetailsProjectsInfo => ({
  items: titles.map((title, i) => ({
    item_id: `item-${i}`,
    project: { id: `P${i}`, number: i, title, url: 'https://x', owner_login: 'acme', closed: false, viewer_can_update: true },
    status: null,
    status_field: null,
  })),
  scope_missing: false,
  hidden_count: 0,
  viewer_can_edit: true,
  poll_interval_secs: poll,
  token_source: 'gh',
});
const titles = (qc: QueryClient) => qc.getQueryData<DetailsProjectsInfo>(keys.detailsProjects(7))!.items.map((i) => i.project.title);

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let refresh: ReturnType<typeof useRefresh>;
let remove: ReturnType<typeof useRemoveFromProjects>;
let setStatus: ReturnType<typeof useSetProjectStatus>;

function Harness({ open }: { open: boolean }) {
  useDetailsProjects(7, open);
  const a = useRefresh(7);
  const b = useRemoveFromProjects(7);
  const c = useSetProjectStatus(7);
  useEffect(() => {
    refresh = a;
    remove = b;
    setStatus = c;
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
function interval(): number | false | undefined {
  const query = qc.getQueryCache().find({ queryKey: keys.detailsProjects(7) })!;
  const fn = query.observers[0].options.refetchInterval as (q: Query) => number | false | undefined;
  return fn(query);
}
const ITEM = [{ project_id: 'P0', item_id: 'item-0' }];

beforeEach(() => {
  apiPost.mockReset().mockResolvedValue({});
  getDetailsProjects.mockReset().mockResolvedValue(info(45, ['Roadmap']));
  removeFromProjects.mockReset();
  setProjectStatus.mockReset();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useDetailsProjects', () => {
  it('reads nothing while the panel is closed, once when it opens, and again on each open', async () => {
    await render(false);
    expect(getDetailsProjects).not.toHaveBeenCalled();
    await render(true);
    expect(getDetailsProjects).toHaveBeenCalledTimes(1);
    await render(false);
    await render(true);
    expect(getDetailsProjects).toHaveBeenCalledTimes(2);
  });

  it('a manual Refresh re-reads an open panel’s projects and only marks a closed one’s', async () => {
    await render(true);
    getDetailsProjects.mockResolvedValue(info(45, ['Roadmap', 'Backlog']));
    await act(async () => {
      await refresh.mutateAsync();
    });
    await settle();
    expect(getDetailsProjects).toHaveBeenCalledTimes(2);
    expect(titles(qc)).toEqual(['Roadmap', 'Backlog']);
    await render(false);
    await act(async () => {
      await refresh.mutateAsync();
    });
    await settle();
    expect(getDetailsProjects).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(keys.detailsProjects(7))?.isInvalidated).toBe(true);
  });

  it('polls by poll_interval_secs; a 401 / 403 stops it, a rate limit and a 502 go on', async () => {
    await render(true);
    expect(interval()).toBe(45_000);
    for (const status of [401, 403]) {
      getDetailsProjects.mockRejectedValue(new ApiError(status, 'Resource not accessible'));
      await act(async () => {
        await qc.refetchQueries({ queryKey: keys.detailsProjects(7) });
      });
      expect(interval()).toBe(false);
    }
    getDetailsProjects.mockRejectedValue(apiErrorWithCode(403, 'API rate limit exceeded', 'rate_limited'));
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.detailsProjects(7) });
    });
    expect(interval()).toBe(45_000);
    getDetailsProjects.mockRejectedValue(new ApiError(502, 'bad gateway'));
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.detailsProjects(7) });
    });
    expect(interval()).toBe(45_000);
  });
});

describe('a Projects change', () => {
  it('writes the answer in and drops the cached project candidates (not other kinds or sessions)', async () => {
    await render(true);
    qc.setQueryData(keys.detailsCandidates(7, 'projects', ''), { items: [] });
    qc.setQueryData(keys.detailsCandidates(7, 'labels', ''), { items: [] });
    qc.setQueryData(keys.detailsCandidates(8, 'projects', ''), { items: [] });
    removeFromProjects.mockResolvedValue(info(30, ['Kept']));
    await act(async () => {
      await remove.mutateAsync(ITEM);
    });
    expect(titles(qc)).toEqual(['Kept']);
    expect(qc.getQueryState(keys.detailsCandidates(7, 'projects', ''))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.detailsCandidates(7, 'labels', ''))?.isInvalidated).toBe(false);
    expect(qc.getQueryState(keys.detailsCandidates(8, 'projects', ''))?.isInvalidated).toBe(false);
  });

  it('re-reads the list after a 422, as part of the change may already be on GitHub', async () => {
    await render(true);
    removeFromProjects.mockRejectedValue(new ApiError(422, 'Could not remove'));
    getDetailsProjects.mockResolvedValue(info(45, ['Roadmap', 'Landed']));
    await act(async () => {
      await remove.mutateAsync(ITEM).catch(() => undefined);
    });
    await settle();
    expect(getDetailsProjects).toHaveBeenCalledTimes(2);
    expect(titles(qc)).toEqual(['Roadmap', 'Landed']);
  });

  it('re-reads the list after a 403 project_scope too (the read then says scope_missing)', async () => {
    await render(true);
    setProjectStatus.mockRejectedValue(apiErrorWithCode(403, 'Resource not accessible', 'project_scope', 'gh'));
    getDetailsProjects.mockResolvedValue({ ...info(45), scope_missing: true, hidden_count: 1 });
    await act(async () => {
      await setStatus.mutateAsync({ project_id: 'P0', item_id: 'item-0', field_id: 'F', option_id: null }).catch(() => undefined);
    });
    await settle();
    expect(qc.getQueryData<DetailsProjectsInfo>(keys.detailsProjects(7))!.scope_missing).toBe(true);
  });

  it('overlapping changes write nothing and refetch once after the last', async () => {
    await render(true);
    let first!: (v: DetailsProjectsInfo) => void;
    removeFromProjects.mockReturnValueOnce(new Promise((r) => (first = r))).mockResolvedValueOnce(info(45, ['Stale']));
    getDetailsProjects.mockResolvedValue(info(45, ['Final']));
    let p1!: Promise<unknown>;
    await act(async () => {
      p1 = remove.mutateAsync(ITEM);
      await remove.mutateAsync(ITEM).catch(() => undefined);
    });
    await act(async () => first(info(45, ['Older'])));
    await p1;
    await settle();
    expect(getDetailsProjects).toHaveBeenCalledTimes(2); // the open's read and one after the last write
    expect(titles(qc)).toEqual(['Final']);
  });
});

describe('parseErrorBody', () => {
  it('carries the code and token_source of a 403 project_scope', () => {
    expect(parseErrorBody({ error: 'x', code: 'project_scope', token_source: 'env' })).toMatchObject({
      message: 'x',
      code: 'project_scope',
      tokenSource: 'env',
    });
  });
});
