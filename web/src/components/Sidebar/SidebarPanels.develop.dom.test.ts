// @vitest-environment happy-dom
//
// The rail and panels the Develop screen draws from `SidebarPanels` (docs/design.md §68 「画面」), under
// `DevelopScopeProvider`: only Details, Conversations and Checks, on the right, saved apart from the Review
// sidebar's panel, for a branch session whose pull request is in `branch_pr`, with no request that hangs on a diff.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys, useThreadsBoundary } from '../../api/queries';
import type { ChecksInfo, ReviewersInfo, SessionInfo } from '../../api/types';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceContext } from '../../lib/diffSource';
import { DevelopScopeProvider } from '../../lib/developScope';
import { useAppStore } from '../../store';
import { SidebarPanels } from './SidebarPanels';

vi.mock('./ChecksPanel', () => ({ ChecksPanel: () => createElement('div', { id: 'checks-stub' }) }));
vi.mock('./ConversationPanel', () => ({ ConversationPanel: () => createElement('div', { id: 'conversation-stub' }) }));
vi.mock('./DetailsPanel', () => ({ DetailsPanel: () => createElement('div', { id: 'details-stub' }) }));

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const getThreads = vi.fn();
const getReviewers = vi.fn<(id: number) => Promise<ReviewersInfo>>();
const getChecks = vi.fn<(id: number) => Promise<ChecksInfo>>();
const getConversation = vi.fn();
const getDetails = vi.fn();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  getThreads: (id: number) => getThreads(id),
  getReviewers: (id: number) => getReviewers(id),
  getChecks: (id: number) => getChecks(id),
  getConversation: (id: number) => getConversation(id),
  getDetails: (id: number) => getDetails(id),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BRANCH = {
  id: 7,
  kind: { type: 'local_branch', name: 'feature/x' },
  head_sha: 'c'.repeat(40),
  merge_base_sha: 'b'.repeat(40),
  branch_pr: { number: 3, title: 'T', state: 'open', head_sha: 'a'.repeat(40) },
} as SessionInfo;

let container: HTMLDivElement;
let railHost: HTMLDivElement;
let root: Root;
let qc: QueryClient;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
async function mountPanels(developContext?: { diff: boolean; pr: boolean }) {
  // While the changes show, the screen puts the snapshot's read-only source around the panels (§69).
  const panels = createElement(SidebarPanels, { sessionId: 7, railHost, ...(developContext ? { developContext } : {}) });
  const scoped = createElement(DevelopScopeProvider, { value: true }, panels);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          DiffSourceContext.Provider,
          { value: developContext?.diff ? { readOnly: true, commit: null, snapshot: { base: 'b'.repeat(40), tree: 'c'.repeat(40) } } : { readOnly: false, commit: null, snapshot: null } },
          developContext ? createElement(SearchProvider, { sessionId: 7 } as never, scoped) : scoped,
        ),
      ),
    );
  });
  await settle();
}
const railButton = (id: string) => railHost.querySelector<HTMLButtonElement>(`button[data-rail-panel="${id}"]`);
const railIds = () => [...railHost.querySelectorAll('button')].map((b) => b.dataset.railPanel);
const heading = () => container.querySelector<HTMLElement>('[data-sidebar-heading]');

beforeEach(() => {
  apiGet.mockReset().mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return BRANCH;
    throw new Error(`unexpected ${path}`);
  });
  getThreads.mockReset().mockResolvedValue({ head_sha: 'a'.repeat(40), last_review_at: null, threads: [], poll_interval_secs: 30 });
  getReviewers.mockReset().mockResolvedValue({ reviewers: [], poll_interval_secs: 30 } as unknown as ReviewersInfo);
  getChecks.mockReset().mockResolvedValue({
    items: [],
    summary: { failing: 0, pending: 0, success: 0, neutral: 0 },
    poll_interval_secs: 30,
  } as unknown as ChecksInfo);
  getConversation.mockReset().mockResolvedValue({ items: [], poll_interval_secs: 30 });
  getDetails.mockReset().mockRejectedValue(new Error('stub'));
  useAppStore.setState({
    developPanel: null,
    developLastPanel: 'reviewers',
    sidebarPanel: 'files',
    sidebarLastPanel: 'files',
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  railHost = document.createElement('div');
  document.body.appendChild(railHost);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  railHost.remove();
});

describe('SidebarPanels in the Develop screen', () => {
  it('has Details, Conversations and Checks only, for a branch session, in the right rail', async () => {
    await mountPanels();
    expect(railIds()).toEqual(['reviewers', 'conversation', 'checks']);
    expect(railHost.querySelector('[role="group"]')!.getAttribute('aria-label')).toBe('Pull request panels');
    // Develop's phone and Chrome extension buttons sit under the worktree list, next to the feedback button (Issues #1548, #1570).
    expect(railHost.querySelector('[data-rail-action="remote-access"]')).toBeNull();
    expect(railHost.querySelector('[data-rail-action="chrome-extension"]')).toBeNull();
    // Nor is the feedback button: Develop's sits under the worktree list (Issue #1476).
    expect(railHost.querySelector('[data-rail-action="feedback"]')).toBeNull();
    expect(railHost.querySelector('[class*="railFooter"]')).toBeNull();
    // The right rail's open icon has its line on the left, the inner edge.
    useAppStore.setState({ developPanel: 'checks' });
    await settle();
    expect(railButton('checks')!.className).toMatch(/railButtonActiveRight/);
  });

  it('is closed on a fresh install: no heading, no icon pressed', async () => {
    await mountPanels();
    expect(heading()).toBeNull();
    expect(railHost.querySelectorAll('[aria-pressed="true"]')).toHaveLength(0);
  });

  it('opens the saved Develop panel, not the Review sidebar\'s', async () => {
    useAppStore.setState({ developPanel: 'conversation', sidebarPanel: 'files' });
    await mountPanels();
    expect(heading()!.textContent).toContain('Conversations');
    expect(railButton('conversation')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('a rail icon writes the Develop panel and leaves the Review sidebar alone', async () => {
    useAppStore.setState({ sidebarPanel: 'calls', sidebarLastPanel: 'calls' });
    await mountPanels();
    await act(async () => railButton('checks')!.click());
    expect(useAppStore.getState()).toMatchObject({ developPanel: 'checks', developLastPanel: 'checks', sidebarPanel: 'calls', sidebarLastPanel: 'calls' });
    await act(async () => railButton('checks')!.click());
    expect(useAppStore.getState()).toMatchObject({ developPanel: null, developLastPanel: 'checks', sidebarPanel: 'calls' });
  });

  it('draws no body for the diff panels and reads no file list, but reads the threads (read-only) for Conversations', async () => {
    await mountPanels();
    expect(container.querySelector('[data-sidebar-panel="files"]')).toBeNull();
    expect(container.querySelector('[data-sidebar-panel="threads"]')).toBeNull();
    expect(getThreads).toHaveBeenCalledWith(7);
    expect(apiGet.mock.calls.some(([p]) => p.includes('/files'))).toBe(false);
  });

  it('reads Checks, Conversations and Reviewers for a branch session even with the panel closed (the rail\'s marks and counts)', async () => {
    await mountPanels();
    expect(getChecks).toHaveBeenCalledWith(7);
    expect(getConversation).toHaveBeenCalledWith(7);
    expect(getReviewers).toHaveBeenCalledWith(7);
  });

  it('re-reads on the server\'s interval only while a panel is open', async () => {
    await mountPanels();
    const interval = (key: readonly unknown[]) => {
      const options = qc.getQueryCache().find({ queryKey: key })!.observers[0]!.options;
      return options.refetchInterval;
    };
    expect(interval(keys.reviewers(7))).toBe(false);
    expect(interval(keys.conversation(7))).toBe(false);
    expect(interval(keys.developThreads(7))).toBe(false);
    await act(async () => railButton('conversation')!.click());
    await settle();
    expect(typeof interval(keys.reviewers(7))).toBe('function');
    expect(typeof interval(keys.conversation(7))).toBe('function');
    expect(typeof interval(keys.developThreads(7))).toBe('function');
    await act(async () => railButton('conversation')!.click());
    await settle();
    expect(interval(keys.reviewers(7))).toBe(false);
    expect(interval(keys.developThreads(7))).toBe(false);
  });

  it('reads the Details sections only while Details is the open panel', async () => {
    await mountPanels();
    expect(getDetails).not.toHaveBeenCalled();
    await act(async () => railButton('reviewers')!.click());
    await settle();
    expect(getDetails).toHaveBeenCalledWith(7);
  });

  it('opening a panel reads again what is older than poll_interval_secs, and only that', async () => {
    await mountPanels();
    const old = { updatedAt: Date.now() - 60_000 };
    qc.setQueryData(keys.conversation(7), { items: [], poll_interval_secs: 30 }, old);
    qc.setQueryData(keys.checks(7), { items: [], summary: { failing: 0, pending: 0, success: 0, neutral: 0 }, poll_interval_secs: 30 }, { updatedAt: Date.now() });
    getConversation.mockClear();
    getChecks.mockClear();
    await act(async () => railButton('conversation')!.click());
    await settle();
    expect(getConversation).toHaveBeenCalledTimes(1);
    expect(getChecks).not.toHaveBeenCalled();
    // Closing it reads nothing.
    qc.setQueryData(keys.conversation(7), { items: [], poll_interval_secs: 30 }, old);
    getConversation.mockClear();
    await act(async () => railButton('conversation')!.click());
    await settle();
    expect(getConversation).not.toHaveBeenCalled();
  });

  it('reads nothing on opening when poll_interval_secs is 0', async () => {
    await mountPanels();
    qc.setQueryData(keys.conversation(7), { items: [], poll_interval_secs: 0 }, { updatedAt: Date.now() - 3_600_000 });
    getConversation.mockClear();
    await act(async () => railButton('conversation')!.click());
    await settle();
    expect(getConversation).not.toHaveBeenCalled();
  });

  it('reads the threads into the Develop screen\'s own cache, never the one the Review diff reads', async () => {
    await mountPanels();
    expect(getThreads).toHaveBeenCalledWith(7);
    expect(qc.getQueryData(keys.developThreads(7))).toBeDefined();
    expect(qc.getQueryData(keys.threads(7))).toBeUndefined();
  });

  it('shows the latest threads of an adopted pull request whose follow is held, and counts New from its own cache', async () => {
    const held = { ...BRANCH, kind: { type: 'pull_request', number: 3 }, head_sha: 'a'.repeat(40), remote_head: 'b'.repeat(40), branch_pr: null } as unknown as SessionInfo;
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return held;
      throw new Error(`unexpected ${path}`);
    });
    await mountPanels();
    getThreads.mockResolvedValue({ head_sha: 'b'.repeat(40), last_review_at: 'x', threads: [], poll_interval_secs: 30 });
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['session', 7] });
    });
    await settle();
    expect(qc.getQueryData<{ head_sha: string }>(keys.developThreads(7))?.head_sha).toBe('b'.repeat(40));
    expect(qc.getQueryData(keys.threads(7))).toBeUndefined();
    // The New boundary reads the Develop cache.
    function Probe() {
      return createElement('span', { id: 'boundary' }, useThreadsBoundary(7) ?? 'none');
    }
    const probe = document.createElement('div');
    document.body.appendChild(probe);
    const probeRoot = createRoot(probe);
    await act(async () => {
      probeRoot.render(createElement(QueryClientProvider, { client: qc }, createElement(DevelopScopeProvider, { value: true }, createElement(Probe))));
    });
    expect(probe.textContent).toBe('x');
    await act(async () => {
      probeRoot.render(createElement(QueryClientProvider, { client: qc }, createElement(Probe)));
    });
    expect(probe.textContent).toBe('none');
    act(() => probeRoot.unmount());
    probe.remove();
  });

  // docs/design.md §69 「右のレール」
  describe('while the worktree\'s changes show', () => {
    const SNAP = `/api/sessions/7/worktree-changes/${'b'.repeat(40)}/${'c'.repeat(40)}`;
    beforeEach(() => {
      // The search (`useSearch`) reads the suggestions and questions through client functions this test does not stub: nothing there.
      vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })));
      apiGet.mockImplementation(async (path) => {
        if (path.split('?')[0] === '/api/sessions/7') return BRANCH;
        if (path === `${SNAP}/files`) return ['a.ts', 'b.ts'].map((p) => ({ path: p, kind: { type: 'modified' }, added: 1, removed: 0, viewed: false, collapsed: false, changed_since_viewed: false, generated: false, viewed_pattern: false }));
        throw new Error(`unexpected ${path}`);
      });
    });

    afterEach(() => vi.unstubAllGlobals());

    it('adds Files, Calls and Usages above Details, Conversations and Checks, in that order', async () => {
      await mountPanels({ diff: true, pr: true });
      expect(railIds()).toEqual(['files', 'calls', 'callers', 'reviewers', 'conversation', 'checks']);
    });

    it('with no pull request has the diff\'s panels only, and reads no pull request data', async () => {
      await mountPanels({ diff: true, pr: false });
      expect(railIds()).toEqual(['files', 'calls', 'callers']);
      expect(getChecks).not.toHaveBeenCalled();
      expect(getConversation).not.toHaveBeenCalled();
      expect(getReviewers).not.toHaveBeenCalled();
    });

    it('reads the snapshot\'s file list (not the session\'s) and shows the count without Viewed', async () => {
      await mountPanels({ diff: true, pr: true });
      expect(apiGet.mock.calls.some(([p]) => p === `${SNAP}/files`)).toBe(true);
      expect(apiGet.mock.calls.some(([p]) => p === '/api/sessions/7/files')).toBe(false);
      useAppStore.setState({ developPanel: 'files' });
      await settle();
      expect(heading()!.textContent).toContain('Files');
      expect(heading()!.textContent).toContain('2');
      expect(heading()!.textContent).not.toContain('/');
    });

    it('keeps reading, counting and polling Conversations\' threads although the diff is read-only', async () => {
      getThreads.mockResolvedValue({ head_sha: 'a'.repeat(40), last_review_at: 'x', threads: [], poll_interval_secs: 30 });
      await mountPanels({ diff: true, pr: true });
      expect(getThreads).toHaveBeenCalledWith(7);
      expect(qc.getQueryData(keys.developThreads(7))).toBeDefined();
      // The New count of the Conversations heading is there (the boundary is set).
      useAppStore.setState({ developPanel: 'conversation' });
      await settle();
      expect(railButton('conversation')).not.toBeNull();
      const options = qc.getQueryCache().find({ queryKey: keys.developThreads(7) })!.observers[0]!.options;
      expect(options.enabled).toBe(true);
    });

    it('keeps the pull request\'s panels, which Commits (read-only) would hide', async () => {
      await mountPanels({ diff: true, pr: true });
      expect(railButton('reviewers')).not.toBeNull();
      expect(railButton('checks')).not.toBeNull();
    });

    it('draws Files in place of a saved panel it hides (Details with no pull request) and leaves the saved value', async () => {
      useAppStore.setState({ developPanel: 'reviewers' });
      await mountPanels({ diff: true, pr: false });
      expect(heading()!.textContent).toContain('Files');
      expect(useAppStore.getState().developPanel).toBe('reviewers');
    });

    it('draws a saved diff panel closed while the chat shows, and leaves the saved value', async () => {
      useAppStore.setState({ developPanel: 'calls', developLastPanel: 'calls' });
      await mountPanels({ diff: false, pr: true });
      expect(heading()).toBeNull();
      expect(railIds()).toEqual(['reviewers', 'conversation', 'checks']);
      expect(useAppStore.getState().developPanel).toBe('calls');
      // Back on the changes it is the open panel again.
      await mountPanels({ diff: true, pr: true });
      expect(heading()!.textContent).toContain('Calls');
    });
  });
});
