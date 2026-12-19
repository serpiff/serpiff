// @vitest-environment happy-dom
//
// The sidebar's rail and panel headings (docs/design.md §13「レールと 1 区画ずつの表示」, Issue #988):
// the rail's icons, tooltips, marks and clicks, the one open panel under its heading, and the
// heading's right-end info (e.g. Threads' New count). The rail's tooltip carries the same info, so it is
// readable with the panel closed. The panel bodies are stubbed; the reads go through the real queries.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type {
  ChecksInfo,
  ChecksSummary,
  LineThread,
  Reviewer,
  DetailsInfo,
  ReviewersInfo,
  SessionInfo,
  ThreadComment,
  ThreadsInfo,
} from '../../api/types';
import { DiffSourceContext } from '../../lib/diffSource';
import { useAppStore } from '../../store';
import { SidebarPanels } from './SidebarPanels';
import { DETAILS_QUIET } from '../../testing/detailsQuiet';

// The incoming tree (the Usages panel) reports `usagesRows` rows under its root.
let usagesRows: number | null = null;
// What the trees were told: `active` false means no requests and no ticking (they stay mounted).
const activeProps: Record<string, boolean> = {};
vi.mock('../CallsTree/CallsTree', () => ({
  CallsTree: ({ direction, onCount, active }: { direction?: string; onCount?: (n: number | null) => void; active?: boolean }) => {
    activeProps[direction ?? 'outgoing'] = active ?? true;
    useEffect(() => {
      if (direction === 'incoming') onCount?.(usagesRows);
    }, [direction, onCount]);
    return null;
  },
}));
vi.mock('../FileTree/FileTree', () => ({ FileTree: () => createElement('button', { id: 'files-body-button' }, 'file') }));
vi.mock('./ChecksPanel', () => ({
  ChecksPanel: ({ active }: { active: boolean }) => {
    activeProps.checks = active;
    return null;
  },
}));
vi.mock('./ConversationPanel', () => ({ ConversationPanel: () => createElement('div', { id: 'conversation-panel-stub' }) }));
vi.mock('./ThreadsPanel', () => ({ ThreadsPanel: () => null }));
// A stand-in with a piece of state of its own (an open dialog), to see whether the panel is kept or remade.
vi.mock('./DetailsPanel', async () => {
  const { useState } = await import('react');
  return {
    DetailsPanel: () => {
      const [open, setOpen] = useState(false);
      return createElement(
        'div',
        null,
        createElement('button', { id: 'reviewers-body-button', onClick: () => setOpen(true) }, 'r'),
        open ? createElement('div', { role: 'dialog' }, 'details dialog') : null,
      );
    },
  };
});

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const getThreads = vi.fn<(id: number) => Promise<ThreadsInfo>>();
const getReviewers = vi.fn<(id: number) => Promise<ReviewersInfo>>();
const getDetails = vi.fn<(id: number) => Promise<DetailsInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  getThreads: (id: number) => getThreads(id),
  getReviewers: (id: number) => getReviewers(id),
  getDetails: (id: number) => getDetails(id),
  // Not under test: fail without touching the network.
  getConversation: () => Promise.reject(new Error('stub')),
  getChecks: () => Promise.reject(new Error('stub')),
  getSuggestions: () => Promise.reject(new Error('stub')),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const PR = { id: 7, kind: { type: 'pull_request', number: 3 }, head_sha: HEAD, merge_base_sha: BASE } as SessionInfo;

let container: HTMLDivElement;
let railHost: HTMLDivElement;
let root: Root;

/** Mounts the panels with the rail drawn into `railHost`, as `SidebarShell` provides it. */
function panels(qc: QueryClient, sessionId = 7) {
  return createElement(QueryClientProvider, { client: qc }, createElement(SidebarPanels, { sessionId, railHost }));
}
async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
async function mountPanels(qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }), sessionId = 7) {
  await act(async () => {
    root.render(panels(qc, sessionId));
  });
  await settle();
}
const railButton = (id: string) => railHost.querySelector<HTMLButtonElement>(`button[data-rail-panel="${id}"]`);
const railIds = () => [...railHost.querySelectorAll<HTMLButtonElement>('button[data-rail-panel]')].map((b) => b.dataset.railPanel);
/** The rail icon's hover text: the name and the heading's right-end info. */
const tooltip = (id: string) => railButton(id)?.title;
const heading = () => container.querySelector<HTMLElement>('[data-sidebar-heading]');
const bodyOf = (id: string) => container.querySelector<HTMLElement>(`[data-sidebar-panel="${id}"]`);
const bodyShown = (id: string) => bodyOf(id) !== null && !/pbodyHidden/.test(bodyOf(id)!.className);

beforeEach(() => {
  apiGet.mockReset();
  getThreads.mockReset();
  getThreads.mockRejectedValue(new Error('stub'));
  getReviewers.mockReset();
  getDetails.mockReset();
  getDetails.mockRejectedValue(new Error('stub'));
  getReviewers.mockRejectedValue(new Error('stub'));
  apiGet.mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return PR;
    if (path === '/api/sessions/7/files') return [];
    if (path.split('?')[0] === '/api/sessions/8') return { ...PR, id: 8 };
    if (path === '/api/sessions/8/files') return [];
    throw new Error(`unexpected ${path}`);
  });
  useAppStore.setState({ sidebarPanel: 'files', sidebarLastPanel: 'files' });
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
  document.querySelectorAll('[data-diff-scroll]').forEach((e) => e.remove());
});

describe('SidebarPanels — the rail', () => {
  it('has the feedback button above the phone button in the footer (Issue #1476)', async () => {
    await mountPanels();
    const footer = [...railHost.querySelectorAll<HTMLElement>('[data-rail-action]')].map((b) => b.dataset.railAction);
    expect(footer).toEqual(['feedback', 'remote-access']);
  });

  it('has an icon per panel in the order Files, Calls, Usages, Reviewers, Conversations, Threads, Checks (Suggestions and Questions are in the right panel)', async () => {
    await mountPanels();
    expect(railIds()).toEqual(['files', 'calls', 'callers', 'reviewers', 'conversation', 'threads', 'checks']);
  });

  it('names the icons by their tooltip: the name, and the right-end info when there is one', async () => {
    await mountPanels();
    expect(tooltip('files')).toBe('Files 0/0');
    expect(tooltip('callers')).toBe('Usages');
    expect(tooltip('conversation')).toBe('Conversations');
    expect(railButton('files')!.getAttribute('aria-label')).toBe('Files 0/0');
  });

  it('marks the open panel (aria-pressed) and no other', async () => {
    useAppStore.setState({ sidebarPanel: 'calls' });
    await mountPanels();
    expect(railButton('calls')!.getAttribute('aria-pressed')).toBe('true');
    expect(railButton('files')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('points each icon at its panel body with aria-controls', async () => {
    await mountPanels();
    for (const id of railIds()) {
      const target = railButton(id!)!.getAttribute('aria-controls');
      expect(target).toBe(`sidebar-panel-${id}`);
      expect(container.querySelector(`#${target}`)).toBe(bodyOf(id!));
    }
  });

  it('marks nothing while no panel is open, and draws no heading', async () => {
    useAppStore.setState({ sidebarPanel: null });
    await mountPanels();
    expect(railHost.querySelectorAll('[aria-pressed="true"]')).toHaveLength(0);
    expect(heading()).toBeNull();
  });

  it('clicking an icon opens that panel (and remembers it as the last one)', async () => {
    useAppStore.setState({ sidebarPanel: null, sidebarLastPanel: 'files' });
    await mountPanels();
    await act(async () => railButton('threads')!.click());
    expect(useAppStore.getState().sidebarPanel).toBe('threads');
    expect(useAppStore.getState().sidebarLastPanel).toBe('threads');
    expect(heading()!.textContent).toContain('Threads');
  });

  it('clicking another icon switches: the old body is hidden, the new one shown', async () => {
    await mountPanels();
    expect(bodyShown('files')).toBe(true);
    await act(async () => railButton('calls')!.click());
    expect(useAppStore.getState().sidebarPanel).toBe('calls');
    expect(bodyShown('calls')).toBe(true);
    expect(bodyShown('files')).toBe(false);
    // Hidden, not unmounted: the Files tree keeps its state.
    expect(container.querySelector('#files-body-button')).not.toBeNull();
    expect(heading()!.textContent).toContain('Calls');
  });

  it('clicking the open panel\'s icon closes the sidebar, and keeps it as the last panel', async () => {
    useAppStore.setState({ sidebarPanel: 'calls', sidebarLastPanel: 'calls' });
    await mountPanels();
    await act(async () => railButton('calls')!.click());
    expect(useAppStore.getState().sidebarPanel).toBeNull();
    expect(useAppStore.getState().sidebarLastPanel).toBe('calls');
    expect(heading()).toBeNull();
  });

  it('tells Calls, Usages and Checks they are active only while they are the open panel', async () => {
    useAppStore.setState({ sidebarPanel: 'calls' });
    await mountPanels();
    expect(activeProps).toMatchObject({ outgoing: true, incoming: false, checks: false });
    await act(async () => railButton('checks')!.click());
    expect(activeProps).toMatchObject({ outgoing: false, incoming: false, checks: true });
    await act(async () => railButton('callers')!.click());
    expect(activeProps).toMatchObject({ outgoing: false, incoming: true, checks: false });
    await act(async () => railButton('callers')!.click()); // closed
    expect(activeProps).toMatchObject({ outgoing: false, incoming: false, checks: false });
  });

  it('shows only the open panel\'s heading (no collapse chevron)', async () => {
    await mountPanels();
    expect(container.querySelectorAll('[data-sidebar-heading]')).toHaveLength(1);
    expect(container.querySelector('[aria-expanded]')).toBeNull();
  });

  describe('a panel this session hides', () => {
    const local = () =>
      apiGet.mockImplementation(async (path) => {
        if (path.split('?')[0] === '/api/sessions/7') return { ...PR, kind: { type: 'local_branch' } };
        if (path === '/api/sessions/7/files') return [];
        throw new Error(`unexpected ${path}`);
      });

    it('has no icon and no body on a local branch (Reviewers, Conversations, Threads, Checks)', async () => {
      local();
      await mountPanels();
      expect(railIds()).toEqual(['files', 'calls', 'callers']);
      expect(bodyOf('reviewers')).toBeNull();
    });

    it('has no icon on Commits (read-only) either, for a PR session too', async () => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => {
        root.render(
          createElement(
            DiffSourceContext.Provider,
            { value: { readOnly: true, commit: 'c'.repeat(40), snapshot: null } },
            createElement(QueryClientProvider, { client: qc }, createElement(SidebarPanels, { sessionId: 7, railHost })),
          ),
        );
      });
      await settle();
      expect(railIds()).toEqual(['files', 'calls', 'callers']);
    });

    it('shows Files in place of a saved hidden panel, and leaves the saved value alone', async () => {
      local();
      useAppStore.setState({ sidebarPanel: 'reviewers', sidebarLastPanel: 'reviewers' });
      await mountPanels();
      expect(heading()!.textContent).toContain('Files');
      expect(bodyShown('files')).toBe(true);
      expect(railButton('files')!.getAttribute('aria-pressed')).toBe('true');
      expect(useAppStore.getState().sidebarPanel).toBe('reviewers');
      expect(useAppStore.getState().sidebarLastPanel).toBe('reviewers');
    });

    it('clicking the Files icon shown in its place closes the sidebar', async () => {
      local();
      useAppStore.setState({ sidebarPanel: 'reviewers' });
      await mountPanels();
      await act(async () => railButton('files')!.click());
      expect(useAppStore.getState().sidebarPanel).toBeNull();
    });

    it('brings the saved panel back when the PR session is shown again', async () => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      apiGet.mockImplementation(async (path) => {
        if (path.split('?')[0] === '/api/sessions/7') return PR;
        if (path.split('?')[0] === '/api/sessions/9') return { ...PR, id: 9, kind: { type: 'local_branch' } };
        if (path.endsWith('/files')) return [];
        throw new Error(`unexpected ${path}`);
      });
      useAppStore.setState({ sidebarPanel: 'reviewers' });
      await mountPanels(qc, 7);
      expect(heading()!.textContent).toContain('Details');
      await mountPanels(qc, 9);
      expect(heading()!.textContent).toContain('Files');
      await mountPanels(qc, 7);
      expect(heading()!.textContent).toContain('Details');
    });
  });

  it('moves the focus to the diff when switching away from the panel that held it', async () => {
    const diff = document.createElement('div');
    diff.tabIndex = -1;
    diff.setAttribute('data-diff-scroll', '');
    document.body.appendChild(diff);
    await mountPanels();
    const inFiles = container.querySelector<HTMLButtonElement>('#files-body-button')!;
    act(() => inFiles.focus());
    expect(document.activeElement).toBe(inFiles);
    await act(async () => railButton('calls')!.click());
    expect(document.activeElement).toBe(diff);
  });

  it('moves the focus to the diff when the panel that held it goes away because this session hides it', async () => {
    const diff = document.createElement('div');
    diff.tabIndex = -1;
    diff.setAttribute('data-diff-scroll', '');
    document.body.appendChild(diff);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return PR;
      if (path.split('?')[0] === '/api/sessions/9') return { ...PR, id: 9, kind: { type: 'local_branch' } };
      if (path.endsWith('/files')) return [];
      throw new Error(`unexpected ${path}`);
    });
    useAppStore.setState({ sidebarPanel: 'reviewers' });
    await mountPanels(qc, 7);
    const dlg = container.querySelector<HTMLButtonElement>('#reviewers-body-button')!;
    act(() => dlg.focus());
    expect(document.activeElement).toBe(dlg);
    await mountPanels(qc, 9); // Reviewers is hidden: Files is drawn, the Reviewers body is unmounted
    expect(document.activeElement).toBe(diff);
  });

  it('does not steal the focus when a panel is opened or when the focus is elsewhere', async () => {
    const diff = document.createElement('div');
    diff.tabIndex = -1;
    diff.setAttribute('data-diff-scroll', '');
    document.body.appendChild(diff);
    const other = document.createElement('button');
    document.body.appendChild(other);
    useAppStore.setState({ sidebarPanel: null });
    await mountPanels();
    act(() => other.focus());
    await act(async () => useAppStore.getState().openSidebarPanel('files'));
    expect(document.activeElement).toBe(other);
    await act(async () => useAppStore.getState().openSidebarPanel('calls'));
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it('draws no rail without a host (a story or a test of the panels alone)', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SidebarPanels, { sessionId: 7 })));
    });
    await settle();
    expect(railHost.children).toHaveLength(0);
    expect(heading()).not.toBeNull();
  });
});

describe('SidebarPanels — Threads (Issue #807)', () => {
  const BOUNDARY = '2026-10-10T12:00:00Z';
  function comment(id: string, published_at: string): ThreadComment {
    return {
      id,
      author: { login: 'mika', avatar_url: '', bot: false },
      created_at: published_at,
      body: id,
      body_rendered: { segments: [] },
      pending: false,
      published_at,
      review_id: null,
      url: 'https://github.com/o/r/pull/1#discussion_r1',
      mine: false,
    };
  }
  function thread(id: string, publishedAt: string): LineThread {
    return {
      id,
      path: 'a.go',
      subject: 'line',
      side: 'right',
      line: 1,
      start_line: null,
      original_line: 1,
      outdated: false,
      resolved: false,
      resolved_by: null,
      can_resolve: true,
      comments: [comment(`${id}-c`, publishedAt)],
    };
  }
  const threads = [thread('t1', '2026-10-10T13:00:00Z'), thread('t2', '2026-10-10T13:30:00Z'), thread('t3', '2026-10-10T11:00:00Z')];

  async function mountWith(info: ThreadsInfo | null) {
    if (info) getThreads.mockResolvedValue(info);
    await mountPanels();
  }
  const mark = () => railButton('threads')!.querySelector('[data-mark]');

  it('shows the number of New threads in the tooltip and, open, at the heading\'s right end', async () => {
    await mountWith({ head_sha: HEAD, last_review_at: BOUNDARY, threads, poll_interval_secs: 0 });
    expect(tooltip('threads')).toBe('Threads 2');
    await act(async () => railButton('threads')!.click());
    expect(heading()!.textContent).toBe('Threads2');
  });

  it('puts a dot on the icon while there is a New thread, and none otherwise', async () => {
    await mountWith({ head_sha: HEAD, last_review_at: BOUNDARY, threads, poll_interval_secs: 0 });
    expect(mark()?.getAttribute('data-mark')).toBe('new');
    act(() => root.unmount());
    root = createRoot(container);
    await mountWith({ head_sha: HEAD, last_review_at: BOUNDARY, threads: [threads[2]], poll_interval_secs: 0 });
    expect(mark()).toBeNull();
  });

  it('shows no count and no dot without a boundary', async () => {
    await mountWith({ head_sha: HEAD, last_review_at: null, threads, poll_interval_secs: 0 });
    expect(tooltip('threads')).toBe('Threads');
    expect(mark()).toBeNull();
  });

  it('sits right under Conversations', async () => {
    await mountWith(null);
    expect(railIds().indexOf('threads')).toBe(railIds().indexOf('conversation') + 1);
  });

  it('is hidden for a local branch session', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return { ...PR, kind: { type: 'local_branch' } };
      if (path === '/api/sessions/7/files') return [];
      throw new Error(`unexpected ${path}`);
    });
    await mountWith(null);
    expect(railButton('threads')).toBeNull();
  });
});

describe('SidebarPanels — Checks icon (Issue #787)', () => {
  const ZERO: ChecksSummary = { failing: 0, pending: 0, success: 0, neutral: 0, skipped: 0, cancelled: 0 };
  const info = (summary: Partial<ChecksSummary>): ChecksInfo => ({
    head_sha: HEAD,
    summary: { ...ZERO, ...summary },
    items: [],
    poll_interval_secs: 0,
  });

  const mount = (qc: QueryClient, sessionId: number) => mountPanels(qc, sessionId);
  /** The heading's icon (the panel is open). */
  function icon(): SVGElement {
    return heading()!.querySelector('svg[data-state]')!;
  }
  function client(seed: Array<[number, ChecksInfo]>) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    for (const [id, data] of seed) qc.setQueryData(keys.checks(id), data);
    return qc;
  }
  async function setChecks(qc: QueryClient, id: number, data: ChecksInfo) {
    await act(async () => {
      qc.setQueryData(keys.checks(id), data);
    });
    await settle();
  }
  beforeEach(() => {
    useAppStore.setState({ sidebarPanel: 'checks' });
  });

  it('draws a different shape and colour for each state', async () => {
    const shape = async (summary: Partial<ChecksSummary> | null) => {
      const qc = client(summary ? [[7, info(summary)]] : []);
      await mount(qc, 7);
      const svg = icon();
      const out = { state: svg.getAttribute('data-state'), paths: svg.querySelectorAll('path').length, circles: svg.querySelectorAll('path[d^="M8 1.8a6.2 6.2 0 1 1 0"]').length, spins: svg.querySelectorAll('g').length };
      act(() => root.unmount());
      root = createRoot(container);
      return out;
    };
    expect(await shape({ failing: 1, pending: 1 })).toEqual({ state: 'failing', paths: 2, circles: 0, spins: 0 });
    expect(await shape({ pending: 1, success: 1 })).toEqual({ state: 'pending', paths: 1, circles: 0, spins: 1 });
    expect(await shape({ success: 1 })).toEqual({ state: 'success', paths: 2, circles: 1, spins: 0 });
    expect(await shape({ neutral: 1 })).toEqual({ state: 'neutral', paths: 2, circles: 1, spins: 0 });
    expect(await shape(null)).toEqual({ state: 'neutral', paths: 2, circles: 1, spins: 0 });
  });

  it('marks the rail icon red while a check fails and yellow while one runs, nothing otherwise', async () => {
    const mark = async (summary: Partial<ChecksSummary>) => {
      await mount(client([[7, info(summary)]]), 7);
      const m = railButton('checks')!.querySelector('[data-mark]')?.getAttribute('data-mark') ?? null;
      act(() => root.unmount());
      root = createRoot(container);
      return m;
    };
    expect(await mark({ failing: 1, pending: 1 })).toBe('failing');
    expect(await mark({ pending: 1, success: 1 })).toBe('pending');
    expect(await mark({ success: 3 })).toBeNull();
    expect(await mark({})).toBeNull();
  });

  it('shows the counts in the rail tooltip', async () => {
    await mount(client([[7, info({ failing: 1, pending: 2, success: 3 })]]), 7);
    expect(tooltip('checks')).toBe('Checks ✕ 1 ● 2 ✓ 3');
  });

  it('replays the entrance when a running check finishes', async () => {
    const qc = client([[7, info({ pending: 1 })]]);
    await mount(qc, 7);
    const before = icon();
    expect(before.getAttribute('class')).toMatch(/rest/);
    await setChecks(qc, 7, info({ failing: 1 }));
    const after = icon();
    expect(after).not.toBe(before);
    expect(after.getAttribute('data-state')).toBe('failing');
    expect(after.getAttribute('class')).toMatch(/play/);
  });

  it('does not replay for neutral -> success, nor for a state change within a session that stays settled', async () => {
    const qc = client([[7, info({})]]);
    await mount(qc, 7);
    await setChecks(qc, 7, info({ success: 2 }));
    expect(icon().getAttribute('data-state')).toBe('success');
    expect(icon().getAttribute('class')).toMatch(/rest/);
    await setChecks(qc, 7, info({ failing: 1, success: 1 }));
    expect(icon().getAttribute('class')).toMatch(/rest/);
  });

  it('does not replay when the session switches', async () => {
    const qc = client([
      [7, info({ pending: 1 })],
      [8, info({ success: 1 })],
    ]);
    await mount(qc, 7);
    await mount(qc, 8);
    expect(icon().getAttribute('data-state')).toBe('success');
    expect(icon().getAttribute('class')).toMatch(/rest/);
  });

  it('does not play on mount, plays when the panel is opened, and a later state change does not draw the new shape in', async () => {
    useAppStore.setState({ sidebarPanel: 'files' });
    const qc = client([[7, info({})]]);
    await mountPanels(qc, 7);
    await act(async () => railButton('checks')!.click()); // open: plays for neutral
    expect(icon().getAttribute('class')).toMatch(/play/);
    await setChecks(qc, 7, info({ failing: 1 }));
    expect(icon().getAttribute('data-state')).toBe('failing');
    expect(icon().getAttribute('class')).toMatch(/rest/);
    expect(icon().getAttribute('class')).not.toMatch(/play/);
    expect(icon().querySelectorAll('path')).toHaveLength(2); // the X alone, no circle (Issue #1208)
    expect(icon().querySelectorAll('path[d^="M8 1.8a6.2 6.2 0 1 1 0"]')).toHaveLength(0);
  });

  it('after a replay, switching the session leaves the icon at rest', async () => {
    const qc = client([
      [7, info({ pending: 1 })],
      [8, info({ failing: 1 })],
    ]);
    await mount(qc, 7);
    await setChecks(qc, 7, info({ failing: 1 }));
    expect(icon().getAttribute('class')).toMatch(/play/);
    await mount(qc, 8);
    expect(icon().getAttribute('data-state')).toBe('failing');
    expect(icon().getAttribute('class')).toMatch(/rest/);
    expect(icon().getAttribute('class')).not.toMatch(/play/);
  });
});

describe('SidebarPanels — Reviewers (Issue #840)', () => {
  function reviewer(state: Reviewer['state'], login: string): Reviewer {
    return { kind: 'user', login, name: null, avatar_url: null, state, as_code_owner: false, is_viewer: false };
  }
  function info(rows: Reviewer[], canRequest = true): ReviewersInfo {
    return { reviewers: rows, viewer_can_request: canRequest, author_login: 'author', poll_interval_secs: 0 };
  }
  beforeEach(() => {
    useAppStore.setState({ sidebarPanel: 'reviewers' });
  });

  it('shows ✓N ✕N ●N (a zero left out) at the heading\'s right end and in the tooltip', async () => {
    getReviewers.mockResolvedValue(
      info([reviewer('approved', 'a'), reviewer('approved', 'b'), reviewer('awaiting', 'c'), reviewer('commented', 'd')]),
    );
    await mountPanels();
    expect(heading()!.textContent).toBe('Details✓2●1');
    expect(tooltip('reviewers')).toBe('Details ✓2 ●1');
  });

  it('shows nothing when no row has a count', async () => {
    getReviewers.mockResolvedValue(info([reviewer('commented', 'd')]));
    await mountPanels();
    expect(heading()!.textContent).toBe('Details');
    expect(tooltip('reviewers')).toBe('Details');
  });

  it('shows a faint ! when the read failed', async () => {
    await mountPanels();
    expect(heading()!.textContent).toBe('Details!');
    expect(heading()!.querySelector('[aria-label="Failed to load reviewers"]')).not.toBeNull();
    expect(tooltip('reviewers')).toBe('Details !');
  });

  it('has no + in the heading (it is in the Reviewers section, §54)', async () => {
    getReviewers.mockResolvedValue(info([]));
    await mountPanels();
    expect(heading()!.querySelector('button[aria-label="Request reviewers"]')).toBeNull();
  });

  it('reads the details only while the panel is the open one, and again when it opens', async () => {
    getReviewers.mockResolvedValue(info([]));
    getDetails.mockResolvedValue({
      assignees: [],
      labels: [],
      milestone: null,
      ...DETAILS_QUIET,
      viewer_can_edit: true,
      viewer_can_create_labels: true,
      viewer_login: 'noi',
      poll_interval_secs: 0,
    });
    useAppStore.setState({ sidebarPanel: 'files' });
    await mountPanels();
    expect(getDetails).not.toHaveBeenCalled();
    await act(async () => useAppStore.getState().openSidebarPanel('reviewers'));
    await settle();
    expect(getDetails).toHaveBeenCalledTimes(1);
    await act(async () => useAppStore.getState().openSidebarPanel('files'));
    await act(async () => useAppStore.getState().openSidebarPanel('reviewers'));
    await settle();
    expect(getDetails).toHaveBeenCalledTimes(2);
  });

  it('drops an open dialog when another session is shown, and does not bring it back', async () => {
    getReviewers.mockResolvedValue(info([]));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await mountPanels(qc, 7);
    await act(async () => container.querySelector<HTMLButtonElement>('#reviewers-body-button')!.click());
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    await mountPanels(qc, 8);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await mountPanels(qc, 7);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('sits right above Conversations, and is closed (not the open panel) by default', async () => {
    useAppStore.setState({ sidebarPanel: 'files' });
    await mountPanels();
    expect(railIds().indexOf('reviewers')).toBe(railIds().indexOf('conversation') - 1);
    expect(railButton('reviewers')!.getAttribute('aria-pressed')).toBe('false');
  });

  it('is hidden for a local branch session', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/sessions/7') return { ...PR, kind: { type: 'local_branch' } };
      if (path === '/api/sessions/7/files') return [];
      throw new Error(`unexpected ${path}`);
    });
    await mountPanels();
    expect(railButton('reviewers')).toBeNull();
  });
});

describe('SidebarPanels — Usages (Issue #917)', () => {
  beforeEach(() => {
    usagesRows = null;
  });

  it('is named Usages and shows the number of rows under the root, in the tooltip and (open) the heading', async () => {
    usagesRows = 3;
    useAppStore.setState({ sidebarPanel: 'callers' });
    await mountPanels();
    expect(tooltip('callers')).toBe('Usages 3');
    expect(heading()!.textContent).toBe('Usages3');
    expect(railButton('callers')!.title.startsWith('Callers')).toBe(false);
  });

  it('shows the count in the tooltip also while the panel is closed (the tree stays mounted)', async () => {
    usagesRows = 3;
    await mountPanels();
    expect(tooltip('callers')).toBe('Usages 3');
  });

  it('shows no count while there is nothing to count', async () => {
    usagesRows = null;
    await mountPanels();
    expect(tooltip('callers')).toBe('Usages');
  });

  it('shows no count for zero rows', async () => {
    usagesRows = 0;
    await mountPanels();
    expect(tooltip('callers')).toBe('Usages');
  });
});

describe('SidebarPanels — the Conversation pop-out (docs/design.md §48「ポップアウトを閉じる速さ」)', () => {
  const realPanel = () => container.querySelector('#conversation-panel-stub');
  const placeholder = () => [...container.querySelectorAll('div')].some((d) => d.textContent === 'Shown in the dialog' && d.children.length === 0);

  beforeEach(() => {
    useAppStore.setState({ sidebarPanel: 'conversation', sidebarLastPanel: 'conversation', conversationDialogOpen: false });
  });
  afterEach(() => useAppStore.setState({ conversationDialogOpen: false }));

  it('swaps the panel for the placeholder in the same commit as the opening', async () => {
    await mountPanels();
    expect(realPanel()).not.toBeNull();
    // `flushSync` commits only the urgent render; the deferred one waits for the end of `act`.
    let during: { real: boolean; placeholder: boolean } | null = null;
    await act(async () => {
      flushSync(() => useAppStore.getState().setConversationDialogOpen(true));
      during = { real: realPanel() !== null, placeholder: placeholder() };
    });
    expect(during).toEqual({ real: false, placeholder: true });
  });

  it('brings the panel back one deferred render after the closing, not in the same commit', async () => {
    await mountPanels();
    await act(async () => useAppStore.getState().setConversationDialogOpen(true));
    expect(realPanel()).toBeNull();
    let during: { real: boolean; placeholder: boolean } | null = null;
    await act(async () => {
      flushSync(() => useAppStore.getState().setConversationDialogOpen(false));
      during = { real: realPanel() !== null, placeholder: placeholder() };
    });
    expect(during).toEqual({ real: false, placeholder: true });
    expect(realPanel()).not.toBeNull();
    expect(placeholder()).toBe(false);
  });

  it('keeps the placeholder when it is reopened before the deferred render of the closing', async () => {
    await mountPanels();
    await act(async () => useAppStore.getState().setConversationDialogOpen(true));
    await act(async () => {
      flushSync(() => useAppStore.getState().setConversationDialogOpen(false));
      flushSync(() => useAppStore.getState().setConversationDialogOpen(true));
    });
    expect(realPanel()).toBeNull();
    expect(placeholder()).toBe(true);
  });
});

// docs/design.md §96: from outside Calls and Usages are drawn as on the desktop (Calls and Usages need the language server, which is served).
describe('SidebarPanels — over a remote connection', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('has the Calls and Usages icons on a wide .ts.net page', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    useAppStore.setState({ sidebarPanel: 'calls', windowWidth: 1920 });
    await mountPanels();
    expect(railIds()).toEqual(expect.arrayContaining(['files', 'calls', 'callers']));
    expect(bodyShown('calls')).toBe(true);
    expect(useAppStore.getState().sidebarPanel).toBe('calls');
  });
});
