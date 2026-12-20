// @vitest-environment happy-dom
//
// The Details panel in Japanese (Issue #1055, docs/design.md §44 / §54): the section names stay English, the
// rest (empty states, button labels, failures) is Japanese and a failure is re-worded when the language
// changes. The English side is in `DetailsPanel.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { DetailsInfo, DetailsProjectItem, ReviewersInfo } from '../../api/types';
import { useAppStore } from '../../store';
import { DETAILS_QUIET } from '../../testing/detailsQuiet';
import { DetailsPanel } from './DetailsPanel';

vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const removeLabels = vi.fn<(id: number, names: string[]) => Promise<DetailsInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  removeLabels: (id: number, names: string[]) => removeLabels(id, names),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REVIEWERS: ReviewersInfo = { reviewers: [], viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 };
function details(over: Partial<DetailsInfo> = {}): DetailsInfo {
  return {
    assignees: [],
    labels: [{ name: 'bug', color: 'd73a4a', description: null }],
    milestone: { number: 3, title: 'v1.0', state: 'closed', due_on: '2026-12-01T00:00:00Z' },
    ...DETAILS_QUIET,
    viewer_can_edit: true,
    viewer_can_create_labels: true,
    viewer_login: 'noi',
    poll_interval_secs: 0,
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
async function mount(data: DetailsInfo | null) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (data) qc.setQueryData(keys.details(7), data);
  qc.setQueryData(keys.reviewers(7), REVIEWERS);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(DetailsPanel, { sessionId: 7, shown: true })));
  });
  await settle();
}

beforeEach(() => {
  removeLabels.mockReset();
  useAppStore.setState({ language: 'ja' });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  useAppStore.setState({ language: 'en' });
  act(() => root.unmount());
  container.remove();
});

function projectItem(n: number, title: string, status: DetailsProjectItem['status']): DetailsProjectItem {
  return {
    item_id: `item-${n}`,
    project: { id: `P${n}`, number: n, title, url: 'https://x', owner_login: 'acme', closed: false, viewer_can_update: true },
    status,
    status_field: { id: 'F', options: [{ id: 'o1', name: 'Todo', color: 'GREEN' }] },
  };
}

describe('DetailsPanel in Japanese', () => {
  it('words the Projects rows’ Status line', async () => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(keys.detailsProjects(7), {
      items: [projectItem(1, 'Roadmap', { option_id: 'o1', name: 'Todo', color: 'GREEN' }), projectItem(2, 'Triage', null)],
      scope_missing: false,
      hidden_count: 0,
      viewer_can_edit: true,
      poll_interval_secs: 0,
      token_source: 'gh',
    });
    qc.setQueryData(keys.details(7), details());
    qc.setQueryData(keys.reviewers(7), REVIEWERS);
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(DetailsPanel, { sessionId: 7, shown: true })));
    });
    await settle();
    const rows = [...container.querySelectorAll('[data-details-section="projects"] li')];
    expect(rows.map((r) => r.textContent)).toEqual(['Roadmapステータス：Todo', 'Triageステータス：未設定']);
  });

  it('keeps the section names in English and words the rest', async () => {
    await mount(details());
    expect([...container.querySelectorAll('h3')].map((h) => h.textContent)).toEqual([
      'Reviewers',
      'Assignees',
      'Labels',
      'Projects',
      'Milestone',
      'Development',
      'Notifications',
      'Participants 0',
    ]);
    expect([...container.querySelectorAll('button[aria-haspopup]')].map((b) => b.getAttribute('aria-label'))).toEqual([
      'レビューを依頼する',
      '担当者を追加',
      'ラベルを追加',
      'マイルストーンを設定',
      null, // 会話をロック (a button with text, not a +)
    ]);
    const assignees = container.querySelector('[data-details-section="assignees"]')!;
    expect(assignees.textContent).toContain('担当者はいません');
    expect(assignees.textContent).toContain('自分を担当者にする');
    const milestone = container.querySelector('[data-details-section="milestone"] li')!;
    expect(milestone.textContent).toBe('v1.0 クローズ済み');
    expect(milestone.getAttribute('title')).toBe('期日：2026-12-01');
    expect(container.querySelector('button[aria-label="ラベルbugを外す"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="マイルストーンv1.0を外す"]')).not.toBeNull();
  });

  it('words the empty states and the loading state', async () => {
    await mount(details({ labels: [], milestone: null }));
    expect(container.querySelector('[data-details-section="labels"]')!.textContent).toContain('ラベルはありません');
    expect(container.querySelector('[data-details-section="milestone"]')!.textContent).toContain('マイルストーンはありません');
    act(() => root.unmount());
    root = createRoot(container);
    await mount(null);
    expect(container.textContent).toContain('詳細を読み込んでいます…');
  });

  it('words a failed × from the error, in the language of the moment', async () => {
    removeLabels.mockRejectedValue(new ApiError(422, 'Could not resolve'));
    await mount(details());
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="ラベルbugを外す"]')!.click();
    });
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('GitHubが変更を拒否しました（Could not resolve）');
    await act(async () => {
      useAppStore.setState({ language: 'en' });
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('GitHub refused the change: Could not resolve');
  });
});
