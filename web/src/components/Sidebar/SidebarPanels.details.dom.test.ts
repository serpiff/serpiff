// @vitest-environment happy-dom
//
// The Details panel inside the real `SidebarPanels` (Issue #1247, docs/design.md §54 「送ったら閉じる」): the sidebar
// keeps the panels it is not showing mounted (`display: none`), so a failed background write of a Details dialog gets
// a danger toast when another panel was opened (or the sidebar closed) meanwhile, and none while the panel is shown.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import type { AssignedDetailsInfo, DetailsAssignee, DetailsInfo, DetailsProjectsInfo, ReviewersInfo, SessionInfo } from '../../api/types';
import { resetDetailsWrites } from '../../lib/detailsWrites';
import { useAppStore } from '../../store';
import { DETAILS_QUIET } from '../../testing/detailsQuiet';
import { SidebarPanels } from './SidebarPanels';

vi.mock('../CallsTree/CallsTree', () => ({ CallsTree: () => null }));
vi.mock('../FileTree/FileTree', () => ({ FileTree: () => null }));
vi.mock('./ChecksPanel', () => ({ ChecksPanel: () => null }));
vi.mock('./ConversationPanel', () => ({ ConversationPanel: () => null }));
vi.mock('./ThreadsPanel', () => ({ ThreadsPanel: () => null }));
vi.mock('./EmptyMark', () => ({ EmptyMark: ({ text }: { text: string }) => createElement('div', null, text) }));

const mika: DetailsAssignee = { login: 'mika', name: null, avatar_url: null, bot: false };
const DETAILS: DetailsInfo = {
  assignees: [],
  labels: [],
  milestone: null,
  ...DETAILS_QUIET,
  viewer_can_edit: true,
  viewer_can_create_labels: true,
  viewer_login: 'noi',
  poll_interval_secs: 0,
};
const REVIEWERS: ReviewersInfo = { reviewers: [], viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 };
const PROJECTS: DetailsProjectsInfo = { items: [], scope_missing: false, hidden_count: 0, viewer_can_edit: true, poll_interval_secs: 0, token_source: 'gh' };

const addAssignees = vi.fn<(id: number, logins: string[]) => Promise<AssignedDetailsInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: async (path: string) => {
    if (path.split('?')[0] === '/api/sessions/7') return PR;
    if (path.endsWith('/files')) return [];
    throw new Error(`unexpected ${path}`);
  },
  getThreads: () => Promise.reject(new Error('stub')),
  getConversation: () => Promise.reject(new Error('stub')),
  getChecks: () => Promise.reject(new Error('stub')),
  getSuggestions: () => Promise.reject(new Error('stub')),
  getReviewers: () => Promise.resolve(REVIEWERS),
  getDetails: () => Promise.resolve(DETAILS),
  getDetailsProjects: () => Promise.resolve(PROJECTS),
  getDetailsCandidates: () => Promise.resolve({ items: [mika] }),
  addAssignees: (id: number, logins: string[]) => addAssignees(id, logins),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PR = { id: 7, kind: { type: 'pull_request', number: 3 }, head_sha: 'a'.repeat(40), merge_base_sha: 'b'.repeat(40) } as SessionInfo;

let container: HTMLDivElement;
let railHost: HTMLDivElement;
let root: Root;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
const toasts = () => useAppStore.getState().toasts.map((t) => `${t.tone}: ${t.text}`);
async function click(el: HTMLElement) {
  await act(async () => el.click());
  await settle();
}

/** Shows the Details panel, sends `Assign` for mika (the answer comes when `finish` is called), and returns `finish`. */
async function sendAssign() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useAppStore.setState({ sidebarPanel: 'reviewers', sidebarLastPanel: 'reviewers' });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(SidebarPanels, { sessionId: 7, railHost })));
  });
  await settle();
  let reject!: (e: unknown) => void;
  addAssignees.mockReturnValue(new Promise((_, rej) => (reject = rej)));
  await click(container.querySelector<HTMLElement>('button[aria-label="Add assignees"]')!);
  await click(document.querySelector<HTMLElement>('[role="option"]')!);
  await click([...document.querySelectorAll('button')].find((b) => b.textContent === 'Assign')!);
  return reject;
}

beforeEach(() => {
  resetDetailsWrites();
  useAppStore.setState({ toasts: [] });
  addAssignees.mockReset();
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

describe('SidebarPanels — a Details write failing', () => {
  it('raises a toast when another panel was opened meanwhile (the Details panel stays mounted, hidden)', async () => {
    const fail = await sendAssign();
    act(() => useAppStore.setState({ sidebarPanel: 'files' }));
    await settle();
    expect(container.querySelector('[data-details-section="assignees"]')).not.toBeNull(); // still mounted
    await act(async () => fail(new ApiError(502, 'GitHub request failed')));
    await settle();
    expect(toasts()).toEqual(['danger: Failed to update the pull request: GitHub request failed']);
  });

  it('raises a toast when the sidebar was closed meanwhile', async () => {
    const fail = await sendAssign();
    act(() => useAppStore.setState({ sidebarPanel: null }));
    await settle();
    await act(async () => fail(new ApiError(502, 'GitHub request failed')));
    await settle();
    expect(toasts()).toEqual(['danger: Failed to update the pull request: GitHub request failed']);
  });

  it('shows the line and raises no toast while the panel stays the shown one', async () => {
    const fail = await sendAssign();
    await act(async () => fail(new ApiError(502, 'GitHub request failed')));
    await settle();
    expect(toasts()).toEqual([]);
    expect(container.querySelector('[data-details-section="assignees"] [role="alert"]')?.textContent).toContain('Failed to update the pull request');
  });
});
