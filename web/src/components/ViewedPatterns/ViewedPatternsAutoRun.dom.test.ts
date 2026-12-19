// @vitest-environment happy-dom
//
// `ViewedPatternsAutoRun` (Issue #773, docs/design.md §40 「作成時の自動実行」): a session with
// `viewed_patterns_pending` runs once — the confirmation (on), a direct mark with a toast (off),
// nothing visible for 0 files — and the mark is cleared; a session info read again, a re-render or
// StrictMode do not run it twice.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { onSessionUpdated } from '../../api/events';
import { keys } from '../../api/queries';
import type { RepoSettings, SessionInfo, ViewedPatternsMatches } from '../../api/types';
import { REPO, SESSION_INFO } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { ViewedPatternsAutoRun } from './ViewedPatternsAutoRun';
import { ViewedPatternsConfirmDialog } from './ViewedPatternsConfirmDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

// The app's answer about this window's place (§89); resolved at once unless a test holds it.
const roleReady = vi.fn<() => Promise<void>>(() => Promise.resolve());
vi.mock('../../lib/windowRole', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/windowRole')>()),
  windowRoleReady: () => roleReady(),
}));
const isApp = vi.fn<() => boolean>(() => false);
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  isApp: () => isApp(),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SID = SESSION_INFO.id;
const PENDING: SessionInfo = { ...SESSION_INFO, viewed_patterns_pending: true };
const HEAD = SESSION_INFO.head_sha;
const FILE = (path: string) => ({ path, status: { type: 'modified' as const }, changed_since_viewed: false });

let settings: RepoSettings;
let matches: ViewedPatternsMatches;
// What the session GET answers (a refetch of the info reads this).
let served: SessionInfo;
let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

const posts = () => apiPost.mock.calls.map((c) => c[0]);

beforeEach(() => {
  settings = { viewed_patterns: '*_test.go', viewed_patterns_auto: true, viewed_patterns_confirm: true, max_managed_worktrees: null, auto_review_sessions: false, auto_review_sessions_since: null };
  matches = { head: HEAD, patterns: '*_test.go', to_mark: [FILE('a_test.go'), FILE('b_test.go')], already_viewed: [] };
  served = SESSION_INFO; // the clear has landed
  roleReady.mockReset().mockImplementation(() => Promise.resolve());
  isApp.mockReset().mockReturnValue(false);
  useAppStore.setState({ fixedMode: null });
  apiGet.mockReset();
  apiPost.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === `/api/repos/${REPO.id}/settings`) return settings;
    if (path === `/api/sessions/${SID}/viewed-patterns/matches`) return matches;
    if (path.split('?')[0] === `/api/sessions/${SID}`) return served;
    throw new Error(`unexpected ${path}`);
  });
  apiPost.mockImplementation(async (path) => (path.endsWith('/mark') ? { marked: matches.to_mark.map((f) => f.path) } : undefined));
  useAppStore.setState({ selectedSessionId: SID, viewedPatternsDialog: null, toasts: [] });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(SID), PENDING);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ selectedSessionId: null, viewedPatternsDialog: null, toasts: [], fixedMode: null });
});

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(strict = false) {
  const tree = createElement(QueryClientProvider, { client: qc }, createElement(ViewedPatternsAutoRun));
  await act(async () => {
    root.render(strict ? createElement(StrictMode, null, tree) : tree);
  });
  await settle();
}

describe('ViewedPatternsAutoRun', () => {
  // docs/design.md §89 「1 つのウィンドウにだけ出すもの」
  it('does not run in the Develop window, and keeps the pending mark', async () => {
    isApp.mockReturnValue(true);
    served = PENDING;
    useAppStore.setState({ fixedMode: 'develop' });
    await mount();
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
    expect(posts()).toEqual([]);
    expect(apiGet.mock.calls.some((c) => String(c[0]).includes('viewed-patterns'))).toBe(false);
  });

  it('runs in the Review window', async () => {
    isApp.mockReturnValue(true);
    served = PENDING; // the mark is still set when the role is known (the session is read again meanwhile)
    useAppStore.setState({ fixedMode: 'review' });
    await mount();
    expect(useAppStore.getState().viewedPatternsDialog).toEqual({ kind: 'confirm', sessionId: SID, autoRun: true });
  });

  it('does not start in the app until the role is known, then runs if it is not the Develop window', async () => {
    isApp.mockReturnValue(true);
    served = PENDING;
    let release!: () => void;
    roleReady.mockImplementation(() => new Promise<void>((r) => (release = r)));
    await mount();
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
    await act(async () => release());
    await settle();
    expect(useAppStore.getState().viewedPatternsDialog).toEqual({ kind: 'confirm', sessionId: SID, autoRun: true });
  });

  it('runs again when the Develop window is no longer fixed', async () => {
    isApp.mockReturnValue(true);
    served = PENDING;
    useAppStore.setState({ fixedMode: 'develop' });
    await mount();
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
    await act(async () => useAppStore.setState({ fixedMode: null }));
    await settle();
    expect(useAppStore.getState().viewedPatternsDialog).toEqual({ kind: 'confirm', sessionId: SID, autoRun: true });
  });

  it('opens the confirmation (confirmation on) and leaves the clearing to it', async () => {
    await mount();
    expect(useAppStore.getState().viewedPatternsDialog).toEqual({ kind: 'confirm', sessionId: SID, autoRun: true });
    expect(posts()).toEqual([]);
  });

  it('shows the confirmation with the list the run read, without reading it again', async () => {
    const tree = createElement(QueryClientProvider, { client: qc }, createElement(ViewedPatternsAutoRun), createElement(ViewedPatternsConfirmDialog));
    await act(async () => {
      root.render(tree);
    });
    await settle();
    expect(apiGet.mock.calls.filter((c) => c[0] === `/api/sessions/${SID}/viewed-patterns/matches`)).toHaveLength(1);
    const apply = [...container.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Apply 2');
    expect(apply?.disabled).toBe(false);
  });

  it('marks at once with a toast (confirmation off), then clears the pending mark', async () => {
    settings = { ...settings, viewed_patterns_confirm: false };
    await mount();
    expect(apiPost).toHaveBeenCalledWith(`/api/sessions/${SID}/viewed-patterns/mark`, {
      paths: ['a_test.go', 'b_test.go'],
      expected_head: HEAD,
    });
    expect(posts()).toEqual([`/api/sessions/${SID}/viewed-patterns/mark`, `/api/sessions/${SID}/viewed-patterns/pending/clear`]);
    expect(useAppStore.getState().toasts.map((t) => t.text)).toEqual(['Marked 2 files viewed by pattern']);
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
  });

  it('shows nothing and clears the pending mark for 0 files', async () => {
    matches = { ...matches, to_mark: [] };
    await mount();
    expect(posts()).toEqual([`/api/sessions/${SID}/viewed-patterns/pending/clear`]);
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('runs once for the session despite StrictMode, re-renders and the info being read again', async () => {
    settings = { ...settings, viewed_patterns_confirm: false };
    await mount(true);
    await mount(true);
    // The mark is still set in the cache (the clear's answer has not replaced it): read again twice.
    await act(async () => {
      qc.setQueryData(keys.session(SID), { ...PENDING });
    });
    await settle();
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.session(SID), exact: true });
    });
    await settle();
    expect(posts().filter((p) => p.endsWith('/mark'))).toHaveLength(1);
    expect(posts().filter((p) => p.endsWith('/pending/clear'))).toHaveLength(1);
  });

  it('does nothing for a session that is not pending', async () => {
    qc.setQueryData(keys.session(SID), SESSION_INFO);
    await mount();
    expect(apiGet).not.toHaveBeenCalledWith(`/api/repos/${REPO.id}/settings`);
    expect(posts()).toEqual([]);
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
  });

  it('toasts a failed mark and still clears the pending mark', async () => {
    settings = { ...settings, viewed_patterns_confirm: false };
    apiPost.mockImplementation(async (path) => {
      if (path.endsWith('/mark')) throw new ApiError(409, 'head moved', undefined, undefined, undefined, undefined, 'head_moved');
      return undefined;
    });
    await mount();
    const toasts = useAppStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].tone).toBe('danger');
    expect(posts()).toContain(`/api/sessions/${SID}/viewed-patterns/pending/clear`);
  });

  it('leaves the pending mark and runs again when the session comes back, if it was left before anything was shown', async () => {
    let resolveMatches: (v: unknown) => void = () => {};
    apiGet.mockImplementation(async (path) => {
      if (path === `/api/repos/${REPO.id}/settings`) return settings;
      if (path === `/api/sessions/${SID}/viewed-patterns/matches`) return new Promise((r) => (resolveMatches = r));
      throw new Error(`unexpected ${path}`);
    });
    await mount();
    useAppStore.setState({ selectedSessionId: SID + 1 });
    await act(async () => resolveMatches(matches));
    await settle();
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
    expect(posts()).toEqual([]);
    // Back again: it runs again.
    apiGet.mockImplementation(async (path) => (path.includes('/settings') ? settings : path.includes('/matches') ? matches : PENDING));
    await act(async () => {
      useAppStore.setState({ selectedSessionId: SID });
    });
    await settle();
    expect(useAppStore.getState().viewedPatternsDialog).toEqual({ kind: 'confirm', sessionId: SID, autoRun: true });
  });

  it('clears the pending mark when its confirmation goes because the session changed', async () => {
    await mount();
    expect(useAppStore.getState().viewedPatternsDialog).not.toBeNull();
    await act(async () => {
      useAppStore.getState().setSelectedSessionId(SID + 1);
    });
    await settle();
    expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
    expect(posts()).toEqual([`/api/sessions/${SID}/viewed-patterns/pending/clear`]);
  });

  it('clears but shows no toast when the session was left during an unconfirmed mark', async () => {
    settings = { ...settings, viewed_patterns_confirm: false };
    let resolveMark: (v: unknown) => void = () => {};
    apiPost.mockImplementation(async (path) => (path.endsWith('/mark') ? new Promise((r) => (resolveMark = r)) : undefined));
    await mount();
    useAppStore.setState({ selectedSessionId: SID + 1 });
    await act(async () => resolveMark({ marked: ['a_test.go'] }));
    await settle();
    expect(useAppStore.getState().toasts).toEqual([]);
    expect(posts()).toContain(`/api/sessions/${SID}/viewed-patterns/pending/clear`);
  });

  it('shows no toast when nothing was marked after all', async () => {
    settings = { ...settings, viewed_patterns_confirm: false };
    apiPost.mockImplementation(async (path) => (path.endsWith('/mark') ? { marked: [] } : undefined));
    await mount();
    expect(useAppStore.getState().toasts).toEqual([]);
    expect(posts()).toContain(`/api/sessions/${SID}/viewed-patterns/pending/clear`);
  });

  describe('waiting for the session to be loaded (Issue #1231)', () => {
    const importing = (error: string | null = null): SessionInfo => ({ ...PENDING, github_sync: { enabled: true, state: 'import', error } });
    const matchesReads = () => apiGet.mock.calls.filter((c) => c[0] === `/api/sessions/${SID}/viewed-patterns/matches`).length;
    const serve = (info: SessionInfo) => {
      served = info;
      qc.setQueryData(keys.session(SID), info);
    };
    const refetchInfo = async () => {
      await act(async () => {
        await qc.invalidateQueries({ queryKey: keys.session(SID), exact: true });
      });
      await settle();
    };

    it('follows the real path: the import ends, session_updated drops the list, and the dialog is not sent back to loading', async () => {
      serve(importing());
      const tree = createElement(QueryClientProvider, { client: qc }, createElement(ViewedPatternsAutoRun), createElement(ViewedPatternsConfirmDialog));
      await act(async () => {
        root.render(tree);
      });
      await settle();
      expect(matchesReads()).toBe(0);
      // The syncer imported GitHub's Viewed: the list read now has one file left.
      matches = { ...matches, to_mark: [FILE('a_test.go')] };
      served = { ...PENDING, github_sync: { enabled: true, state: 'clean', error: null } };
      await act(async () => {
        onSessionUpdated(qc, SID);
      });
      await settle();
      expect(matchesReads()).toBe(1);
      expect(useAppStore.getState().viewedPatternsDialog).toEqual({ kind: 'confirm', sessionId: SID, autoRun: true });
      const apply = [...container.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Apply 1');
      expect(apply?.disabled).toBe(false);
      // Nothing reads the list again afterwards, so Apply stays enabled (no going back to loading).
      await settle();
      expect(matchesReads()).toBe(1);
      expect(apply?.disabled).toBe(false);
    });

    it('does not read the matches while importing, even when the info is read again', async () => {
      serve(importing());
      await mount();
      await refetchInfo();
      await refetchInfo();
      expect(matchesReads()).toBe(0);
      expect(useAppStore.getState().viewedPatternsDialog).toBeNull();
      expect(posts()).toEqual([]);
      serve({ ...PENDING });
      await refetchInfo();
      expect(matchesReads()).toBe(1);
      expect(useAppStore.getState().viewedPatternsDialog).toEqual({ kind: 'confirm', sessionId: SID, autoRun: true });
    });

    it('runs without waiting when the import has recorded a failure', async () => {
      serve(importing('boom'));
      await mount();
      expect(matchesReads()).toBe(1);
      expect(useAppStore.getState().viewedPatternsDialog).toEqual({ kind: 'confirm', sessionId: SID, autoRun: true });
    });

    it('waits while the worktree is preparing, even with a recorded import failure, and runs once it is ready', async () => {
      serve({ ...importing('boom'), worktree_status: 'preparing' });
      await mount();
      await refetchInfo();
      expect(matchesReads()).toBe(0);
      serve(PENDING);
      await refetchInfo();
      expect(matchesReads()).toBe(1);
      expect(useAppStore.getState().viewedPatternsDialog).toEqual({ kind: 'confirm', sessionId: SID, autoRun: true });
    });

    it('waits with the confirmation off too, and marks the list read after the import', async () => {
      settings = { ...settings, viewed_patterns_confirm: false };
      serve(importing());
      await mount();
      await refetchInfo();
      expect(matchesReads()).toBe(0);
      expect(posts()).toEqual([]);
      matches = { ...matches, to_mark: [FILE('a_test.go')] };
      serve(PENDING);
      await refetchInfo();
      expect(matchesReads()).toBe(1);
      expect(apiPost).toHaveBeenCalledWith(`/api/sessions/${SID}/viewed-patterns/mark`, { paths: ['a_test.go'], expected_head: HEAD });
      expect(useAppStore.getState().toasts.map((t) => t.text)).toEqual(['Marked 1 files viewed by pattern']);
    });
  });
});
