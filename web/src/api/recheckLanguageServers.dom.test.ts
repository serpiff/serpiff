// @vitest-environment happy-dom
//
// `useRecheckLanguageServers` (Check again, Issue #290): records the
// languages that were missing/too_old in `recheckingLanguages` before the
// `setup` refetch, retries the now-`ok` ones, refetches every `lsp/status`,
// and only then releases the record — also when something fails, and
// without releasing another overlapping run's languages. Same raw
// `createRoot` setup as `retryLanguageServer.dom.test.ts`; `apiGet` /
// `apiPost` are mocked.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../store';
import type { SetupInfo } from './types';
import { keys, useLspInstallPlan, useRecheckLanguageServers, useSetup } from './queries';
import type { LspInstallPlan } from './types';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string) => Promise<void>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string) => apiPost(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let qc: QueryClient;
const hook: { recheck: ((() => Promise<boolean>) | null) } = { recheck: null };

// Mounts `useSetup` too, so the `setup` query has an observer and a
// `queryFn` like in the app.
function Harness() {
  useSetup();
  // Like the Setup row of a language whose install plan is on screen (Issue #1656).
  useLspInstallPlan('go', true);
  const recheck = useRecheckLanguageServers();
  useEffect(() => {
    hook.recheck = recheck;
  });
  return null;
}

const setupWith = (languages: Record<string, 'ok' | 'missing' | 'too_old'>): SetupInfo =>
  ({ ready: true, languages: Object.fromEntries(Object.entries(languages).map(([id, state]) => [id, { state }])) }) as unknown as SetupInfo;

/** A promise the test settles by hand. */
function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const checking = () => useAppStore.getState().recheckingLanguages;

/** Mounts with `before` as the cached `setup`; the next fetch gives `after`. */
async function mountWith(before: SetupInfo, after: Promise<SetupInfo> | SetupInfo) {
  apiGet.mockReset();
  apiGet.mockResolvedValueOnce(before);
  qc = new QueryClient();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness))));
  apiGet.mockImplementation(() => Promise.resolve(after));
}

beforeEach(() => {
  apiPost.mockReset();
  apiPost.mockResolvedValue(undefined);
  useAppStore.setState({ recheckingLanguages: {} });
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  container = null;
  root = null;
  hook.recheck = null;
});

describe('useRecheckLanguageServers', () => {
  it('holds a missing language from before the setup refetch until the retry and the lsp/status refetch are done', async () => {
    const setupAfter = deferred<SetupInfo>();
    await mountWith(setupWith({ go: 'missing', rust: 'ok' }), setupAfter.promise);
    const statusRefetch = deferred();
    vi.spyOn(qc, 'invalidateQueries').mockReturnValue(statusRefetch.promise);
    const retry = deferred();
    apiPost.mockReturnValue(retry.promise);

    let done = false;
    let run!: Promise<void>;
    await act(async () => {
      run = hook.recheck!().then(() => {
        done = true;
      });
    });
    // Recorded before the refetch lands; `rust` (already ok) is not.
    expect(checking()).toEqual({ go: 1 });

    await act(async () => setupAfter.resolve(setupWith({ go: 'ok', rust: 'ok' })));
    // `setup` says ok now, but the retries are still in flight.
    expect(qc.getQueryData<SetupInfo>(keys.setup())?.languages.go?.state).toBe('ok');
    expect(apiPost.mock.calls.map(([p]) => p).sort()).toEqual(['/api/lsp/go/retry', '/api/lsp/rust/retry']);
    expect(checking()).toEqual({ go: 1 });

    await act(async () => retry.resolve());
    // Retries done, `lsp/status` refetch not yet.
    expect(checking()).toEqual({ go: 1 });
    expect(done).toBe(false);

    await act(async () => statusRefetch.resolve());
    await act(async () => run);
    expect(checking()).toEqual({});
  });

  it('releases the record when a retry fails', async () => {
    await mountWith(setupWith({ go: 'too_old' }), setupWith({ go: 'ok' }));
    vi.spyOn(qc, 'invalidateQueries').mockResolvedValue(undefined);
    apiPost.mockRejectedValue(new Error('network down'));
    await act(async () => hook.recheck!());
    expect(checking()).toEqual({});
  });

  it('resolves true when setup was refetched, even if nothing is ok yet', async () => {
    await mountWith(setupWith({ go: 'missing' }), setupWith({ go: 'missing' }));
    let result: boolean | undefined;
    await act(async () => {
      result = await hook.recheck!();
    });
    expect(result).toBe(true);
  });

  it('releases the record when the setup refetch fails, resolving false', async () => {
    await mountWith(setupWith({ go: 'missing' }), setupWith({ go: 'missing' }));
    apiGet.mockRejectedValue(new Error('server down'));
    let result: boolean | undefined;
    await act(async () => {
      result = await hook.recheck!();
    });
    expect(result).toBe(false);
    expect(apiPost).not.toHaveBeenCalled();
    expect(checking()).toEqual({});
  });

  // The second `refetchQueries` silently cancels the first run's fetch, and
  // the first run rides on the second's result, so both finish their
  // `setup` step together (and both send the idempotent retry). They
  // diverge afterwards: each has its own retry and `lsp/status` refetch, so
  // the test staggers those and checks the earlier run gives back only its
  // own count.
  it('keeps a language held until the last of two overlapping runs finishes', async () => {
    await mountWith(setupWith({ go: 'missing' }), setupWith({ go: 'ok' }));
    const first = deferred<SetupInfo>();
    const second = deferred<SetupInfo>();
    apiGet.mockReset();
    apiGet.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const retries = [deferred(), deferred()];
    apiPost.mockReset();
    apiPost.mockReturnValueOnce(retries[0]!.promise).mockReturnValueOnce(retries[1]!.promise);
    const statusRefetches = [deferred(), deferred()];
    vi.spyOn(qc, 'invalidateQueries')
      .mockReturnValueOnce(statusRefetches[0]!.promise)
      .mockReturnValueOnce(statusRefetches[1]!.promise);

    let runs: Promise<boolean>[] = [];
    await act(async () => {
      runs = [hook.recheck!(), hook.recheck!()];
    });
    expect(checking()).toEqual({ go: 2 });

    await act(async () => {
      first.resolve(setupWith({ go: 'ok' }));
      second.resolve(setupWith({ go: 'ok' }));
    });
    expect(apiPost).toHaveBeenCalledTimes(2);

    // One run gets through its retry and `lsp/status` refetch first.
    await act(async () => retries[0]!.resolve());
    await act(async () => statusRefetches[0]!.resolve());
    expect(checking()).toEqual({ go: 1 });

    await act(async () => retries[1]!.resolve());
    await act(async () => statusRefetches[1]!.resolve());
    await act(async () => {
      await Promise.all(runs);
    });
    expect(checking()).toEqual({});
  });

  it('refetches the lsp/status of both a session and a commit', async () => {
    await mountWith(setupWith({ go: 'ok' }), setupWith({ go: 'ok' }));
    const invalidate = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue(undefined);
    await act(async () => hook.recheck!());
    expect(invalidate).toHaveBeenCalledTimes(1);
    const { predicate } = invalidate.mock.calls[0]![0] as { predicate: (q: { queryKey: readonly unknown[] }) => boolean };
    expect(predicate({ queryKey: keys.lspStatus(1) })).toBe(true);
    expect(predicate({ queryKey: ['commit', 1, 'abc', 'lsp', 'status'] })).toBe(true);
    expect(predicate({ queryKey: keys.setup() })).toBe(false);
  });

  describe('the install plan of a language still not installed (Issue #1656)', () => {
    const NO_TOOL: LspInstallPlan = { command: 'go install golang.org/x/tools/gopls@latest', tool: null, target_dir: null };
    const WITH_TOOL: LspInstallPlan = { ...NO_TOOL, tool: { name: 'go', path: '/usr/local/go/bin/go', version: 'go1.24.2' } };
    const plan = () => qc.getQueryData<LspInstallPlan>(keys.lspInstallPlan('go'));

    /** `setup` answers `setupAfter`; the plan answers what `planAnswers` gives next. */
    async function mountPlans(setupBefore: SetupInfo, setupAfter: SetupInfo, planAnswers: (() => Promise<LspInstallPlan>)[]) {
      apiGet.mockReset();
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/lsp/go/install-plan') return planAnswers.shift()!();
        return setupBefore;
      });
      qc = new QueryClient();
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => root!.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness))));
      expect(plan()).toEqual(NO_TOOL);
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/lsp/go/install-plan') return planAnswers.shift()!();
        return setupAfter;
      });
    }

    it('refetches it, and only then resolves, when nothing is ok yet', async () => {
      const later = deferred<LspInstallPlan>();
      await mountPlans(setupWith({ go: 'missing' }), setupWith({ go: 'missing' }), [async () => NO_TOOL, () => later.promise]);
      let done = false;
      let run!: Promise<boolean>;
      await act(async () => {
        run = hook.recheck!().then((r) => {
          done = true;
          return r;
        });
      });
      expect(done).toBe(false);
      // The record is not held for the plans, only for the retries and `lsp/status` (none to wait for here).
      expect(checking()).toEqual({});
      expect(apiPost).not.toHaveBeenCalled();
      await act(async () => later.resolve(WITH_TOOL));
      expect(await act(async () => run)).toBe(true);
      expect(plan()).toEqual(WITH_TOOL);
      expect(checking()).toEqual({});
    });

    it('does not hold the retries of the ok languages back', async () => {
      const later = deferred<LspInstallPlan>();
      await mountPlans(setupWith({ go: 'too_old', rust: 'ok' }), setupWith({ go: 'too_old', rust: 'ok' }), [async () => NO_TOOL, () => later.promise]);
      let run!: Promise<boolean>;
      await act(async () => {
        run = hook.recheck!();
      });
      expect(apiPost).toHaveBeenCalledWith('/api/lsp/rust/retry');
      // Nor the record of the languages being re-checked: it is for `lsp/status`, done by now.
      expect(checking()).toEqual({});
      await act(async () => later.resolve(WITH_TOOL));
      await act(async () => run);
      expect(plan()).toEqual(WITH_TOOL);
    });

    it('leaves the plan alone for an ok language, and resolves true when the plan cannot be fetched', async () => {
      await mountPlans(setupWith({ go: 'missing' }), setupWith({ go: 'missing' }), [async () => NO_TOOL, () => Promise.reject(new Error('down'))]);
      let result: boolean | undefined;
      await act(async () => {
        result = await hook.recheck!();
      });
      expect(result).toBe(true);
      expect(checking()).toEqual({});

      const invalidate = vi.spyOn(qc, 'invalidateQueries');
      apiGet.mockImplementation(async () => setupWith({ go: 'ok' }));
      await act(async () => hook.recheck!());
      expect(invalidate.mock.calls.filter(([f]) => (f as { queryKey?: unknown }).queryKey !== undefined && (f as { queryKey: unknown[] }).queryKey[0] === 'lspInstallPlan')).toEqual([]);
    });
  });
});
