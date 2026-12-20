// @vitest-environment happy-dom
//
// The request dialog in Japanese (Issue #855, docs/design.md §44 "サイドバーの文言"): the title, the
// candidates' reasons, the footer, `not_added` and the failures read the dictionary's `ja` side. The
// English side is in `RequestReviewersDialog.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { RequestedReviewersInfo, ReviewerCandidate, ReviewerCandidatesInfo, ReviewersBody, ReviewersInfo } from '../../api/types';
import { resetDetailsWrites } from '../../lib/detailsWrites';
import { useAppStore } from '../../store';
import { RequestReviewersDialog } from './RequestReviewersDialog';

const getReviewerCandidates = vi.fn<(id: number, q: string, signal?: AbortSignal) => Promise<ReviewerCandidatesInfo>>();
const requestReviewers = vi.fn<(id: number, body: ReviewersBody) => Promise<RequestedReviewersInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getReviewerCandidates: (id: number, q: string, signal?: AbortSignal) => getReviewerCandidates(id, q, signal),
  requestReviewers: (id: number, body: ReviewersBody) => requestReviewers(id, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function candidate(login: string, over: Partial<ReviewerCandidate> = {}): ReviewerCandidate {
  return { kind: 'user', login, name: null, avatar_url: null, suggested_reason: null, recent: false, ...over };
}
const listInfo: ReviewersInfo = { reviewers: [], viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 };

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
async function mount() {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.reviewers(7), listInfo);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(RequestReviewersDialog, { sessionId: 7, onClose: vi.fn() })));
  });
  await settle();
}
const options = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
const requestBtn = () => [...container.querySelectorAll('button')].find((b) => b.textContent === '依頼する')!;

beforeEach(() => {
  getReviewerCandidates.mockReset();
  requestReviewers.mockReset();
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

describe('RequestReviewersDialog in Japanese', () => {
  beforeEach(() => {
    resetDetailsWrites();
    useAppStore.setState({ toasts: [] });
  });

  it('words the title, the search box, the heading and the reasons', async () => {
    getReviewerCandidates.mockResolvedValue({
      items: [candidate('mika', { suggested_reason: 'commenter' }), candidate('ken', { suggested_reason: 'both' })],
    });
    await mount();
    expect(container.querySelector('h2')?.textContent).toBe('レビューを依頼する');
    const input = container.querySelector('input')!;
    expect(input.getAttribute('placeholder')).toBe('人とチームを検索');
    expect(container.textContent).toContain('おすすめ');
    expect(options()[0].textContent).toContain('このPRにコメント');
    expect(options()[1].textContent).toContain('このPRにコメント・これらのファイルを変更');
  });

  it('words the Recent heading', async () => {
    getReviewerCandidates.mockResolvedValue({ items: [candidate('ken', { recent: true }), candidate('mika')] });
    await mount();
    expect(container.textContent).toContain('最近依頼した人');
    expect(container.textContent).toContain('おすすめ');
  });

  it('words the empty suggestions', async () => {
    getReviewerCandidates.mockResolvedValue({ items: [] });
    await mount();
    expect(container.textContent).toContain('おすすめはありません');
  });

  it('words the footer, not_added and the refusal', async () => {
    getReviewerCandidates.mockResolvedValue({ items: [candidate('mika'), candidate('ken')] });
    requestReviewers.mockResolvedValue({ ...listInfo, not_added: ['ken', 'acme/core'] });
    await mount();
    await act(async () => {
      options()[0].click();
      options()[1].click();
    });
    expect(container.textContent).toContain('2件を選択中');
    await act(async () => {
      requestBtn().click();
    });
    await settle();
    const toasts = () => useAppStore.getState().toasts.map((t) => t.text);
    expect(toasts()).toEqual(['ken、acme/coreは追加されませんでした。このリポジトリにアクセスできない可能性があります']);

    requestReviewers.mockRejectedValue(new ApiError(502, 'bad gateway'));
    act(() => root.unmount());
    root = createRoot(container);
    await mount();
    await act(async () => {
      options()[0].click();
    });
    await act(async () => {
      requestBtn().click();
    });
    await settle();
    expect(toasts()[1]).toBe('レビューを依頼できませんでした（bad gateway）');
  });
});
