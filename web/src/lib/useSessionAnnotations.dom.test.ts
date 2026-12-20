// @vitest-environment happy-dom
//
// `useSessionAnnotations` (Issue #427 stage 3, docs/design.md §29 "取り直し"): it reads the
// Checks list from the cache only (never fetches or polls it), fetches the annotations once the
// list is cached, keeps them across a refetch with the same signature, and refetches when a
// check run's `annotations_count` grows — the previous annotations staying up meanwhile.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys, useChecks } from '../api/queries';
import type { CheckAnnotation, CheckAnnotationsInfo, ChecksInfo } from '../api/types';
import { DiffSourceContext } from './diffSource';
import { useSessionAnnotations } from './useSessionAnnotations';

const getChecks = vi.fn<(id: number) => Promise<ChecksInfo>>();
const getCheckAnnotations = vi.fn<(id: number) => Promise<CheckAnnotationsInfo>>();
const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  getChecks: (id: number) => getChecks(id),
  getCheckAnnotations: (id: number) => getCheckAnnotations(id),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HEAD = 'a'.repeat(40);

function checks(count: number): ChecksInfo {
  return {
    head_sha: HEAD,
    summary: { failing: 1, pending: 0, success: 0, neutral: 0, skipped: 0, cancelled: 0 },
    poll_interval_secs: 0,
    items: [
      {
        type: 'check_run',
        id: 1,
        name: 'build',
        workflow: null,
        event: null,
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        category: 'failing',
        started_at: null,
        completed_at: null,
        details_url: null,
        required: false,
        annotations_count: count,
        actions: null,
      },
    ],
  };
}

function ann(line: number): CheckAnnotation {
  return {
    check_run_id: 1,
    check_name: 'build',
    path: 'a.go',
    start_line: line,
    end_line: line,
    start_column: null,
    end_column: null,
    level: 'failure',
    title: null,
    message: 'm',
    raw_details: null,
  };
}

const response = (...lines: number[]): CheckAnnotationsInfo => ({ head_sha: HEAD, truncated: false, annotations: lines.map(ann) });

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let seen: number[];

function Consumer() {
  seen.push(useSessionAnnotations(7).all.length);
  return null;
}
/** The sidebar's fetching owner of the list. */
function Poller() {
  useChecks(7, true);
  return null;
}

async function flush() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function render(...children: ReturnType<typeof createElement>[]) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, ...children));
  });
  await flush();
}

beforeEach(() => {
  getChecks.mockReset();
  getCheckAnnotations.mockReset();
  apiGet.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return { id: 7, kind: { type: 'pull_request', number: 1 }, head_sha: HEAD };
    throw new Error(`unexpected ${path}`);
  });
  seen = [];
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  qc.clear();
});

describe('useSessionAnnotations', () => {
  it('fetches nothing while the list is not cached, and never fetches the list itself', async () => {
    await render(createElement(Consumer));
    expect(getChecks).not.toHaveBeenCalled();
    expect(getCheckAnnotations).not.toHaveBeenCalled();
    expect(seen.at(-1)).toBe(0);
  });

  it('is empty in Commits (read-only): the annotations are the head\'s lines, not a commit\'s', async () => {
    getChecks.mockResolvedValue(checks(1));
    getCheckAnnotations.mockResolvedValue(response(1));
    const readOnly = createElement(DiffSourceContext.Provider, { key: 'c', value: { readOnly: true, commit: null, snapshot: null } }, createElement(Consumer));
    await render(readOnly, createElement(Poller, { key: 'p' }));
    expect(getCheckAnnotations).not.toHaveBeenCalled();
    expect(seen.at(-1)).toBe(0);
  });

  it('fetches the annotations once the list is cached', async () => {
    getChecks.mockResolvedValue(checks(1));
    getCheckAnnotations.mockResolvedValue(response(1));
    await render(createElement(Consumer, { key: 'c' }));
    expect(getCheckAnnotations).not.toHaveBeenCalled();
    // The same mounted consumer wakes up when the list lands in the cache.
    await render(createElement(Consumer, { key: 'c' }), createElement(Poller, { key: 'p' }));
    expect(getCheckAnnotations).toHaveBeenCalledTimes(1);
    expect(seen.at(-1)).toBe(1);
  });

  it('does not refetch for a list refetch with the same signature, and does when a count grows', async () => {
    getChecks.mockResolvedValueOnce(checks(1));
    getCheckAnnotations.mockResolvedValueOnce(response(1));
    await render(createElement(Consumer, { key: 'c' }), createElement(Poller, { key: 'p' }));
    expect(getCheckAnnotations).toHaveBeenCalledTimes(1);

    getChecks.mockResolvedValueOnce(checks(1));
    const rendersBefore = seen.length;
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.checks(7), exact: true });
    });
    await flush();
    expect(getCheckAnnotations).toHaveBeenCalledTimes(1);
    // `select: annotationsSignature` — an unchanged poll does not even re-render the consumer.
    expect(seen.length).toBe(rendersBefore);

    let resolve!: (v: CheckAnnotationsInfo) => void;
    getCheckAnnotations.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    getChecks.mockResolvedValueOnce(checks(2));
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.checks(7), exact: true });
    });
    await flush();
    expect(getCheckAnnotations).toHaveBeenCalledTimes(2);
    expect(seen.at(-1)).toBe(1); // the previous cards stay up meanwhile
    await act(async () => {
      resolve(response(1, 2));
    });
    await flush();
    expect(seen.at(-1)).toBe(2);
  });
});
