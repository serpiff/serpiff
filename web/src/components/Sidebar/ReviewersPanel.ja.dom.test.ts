// @vitest-environment happy-dom
//
// The Reviewers panel in Japanese (Issue #855, docs/design.md §44 "サイドバーの文言"): the state labels,
// the `ⓒ` and button labels, the empty / loading / failure texts, and the failure of a `×` that is
// re-worded when the language changes. The English side is in `ReviewersPanel.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { Reviewer, ReviewersBody, ReviewersInfo } from '../../api/types';
import { useAppStore } from '../../store';
import { ReviewersPanel } from './ReviewersPanel';

vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const removeReviewRequests = vi.fn<(id: number, body: ReviewersBody) => Promise<ReviewersInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  removeReviewRequests: (id: number, body: ReviewersBody) => removeReviewRequests(id, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function reviewer(over: Partial<Reviewer> = {}): Reviewer {
  return { kind: 'user', login: 'mika', name: 'Mika', avatar_url: null, state: 'awaiting', as_code_owner: false, is_viewer: false, ...over };
}
function info(rows: Reviewer[]): ReviewersInfo {
  return { reviewers: rows, viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 };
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
async function mount(data: ReviewersInfo | null) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (data) qc.setQueryData(keys.reviewers(7), data);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(ReviewersPanel, { sessionId: 7 })));
  });
  await settle();
}

beforeEach(() => {
  removeReviewRequests.mockReset();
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

describe('ReviewersPanel in Japanese', () => {
  it('words the state labels, the code owner mark and the button labels', async () => {
    await mount(
      info([
        reviewer({ login: 'a', state: 'awaiting', as_code_owner: true }),
        reviewer({ login: 'b', state: 'changes_requested' }),
        reviewer({ login: 'c', state: 'approved' }),
        reviewer({ login: 'd', state: 'commented' }),
        reviewer({ kind: 'hidden_team', login: '' }),
      ]),
    );
    const rows = [...container.querySelectorAll('li')].map((li) => li.textContent);
    expect(rows).toEqual([
      'aⓒ●レビュー待ち',
      'b✕変更を依頼済み',
      'c✓承認済み',
      'dコメント済み',
      'チーム（表示できません）●レビュー待ち',
    ]);
    expect(container.querySelector('[title="コードオーナーとして依頼"]')).not.toBeNull();
    const labels = [...container.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));
    expect(labels).toEqual([
      'aへのレビュー依頼を取り下げる',
      'bにレビューを再依頼する',
      'cにレビューを再依頼する',
      'dにレビューを再依頼する',
    ]);
  });

  it('words the empty and the loading states', async () => {
    await mount(info([]));
    expect(container.textContent).toBe('レビュアーはいません');
    act(() => root.unmount());
    root = createRoot(container);
    await mount(null);
    expect(container.textContent).toBe('レビュアーを読み込んでいます…');
  });

  it('words a failed × from the error, in the language of the moment', async () => {
    removeReviewRequests.mockRejectedValue(new ApiError(422, 'Could not resolve'));
    await mount(info([reviewer({ login: 'a' })]));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button')!.click();
    });
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('GitHubがレビュー依頼を拒否しました（Could not resolve）');
    await act(async () => {
      useAppStore.setState({ language: 'en' });
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('GitHub refused the review request: Could not resolve');
  });
});
