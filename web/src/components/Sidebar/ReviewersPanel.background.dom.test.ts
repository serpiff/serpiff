// @vitest-environment happy-dom
//
// The Reviewers section with the request dialog writing in the background (Issue #1247, docs/design.md §43, §54
// 「送ったら閉じる」): `Request` closes the dialog; the people and Teams being asked are rows at once (the ● awaiting
// state, dimmed, a spinner where `×` goes), left out of the candidates; a failure or what GitHub left out is the
// line above the rows (`Retry` for a failure only), the same line a failed `×` / `↻` uses; no section on screen is a
// danger toast. The real dialog runs over the real panel; the API is mocked.

import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { DetailsInfo, RequestedReviewersInfo, Reviewer, ReviewerCandidate, ReviewersBody, ReviewersInfo } from '../../api/types';
import { resetDetailsWrites } from '../../lib/detailsWrites';
import { useAppStore } from '../../store';
import { DETAILS_QUIET } from '../../testing/detailsQuiet';
import { DetailsPanel } from './DetailsPanel';

vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const getReviewers = vi.fn<() => Promise<ReviewersInfo>>();
const requestReviewers = vi.fn<(id: number, body: ReviewersBody) => Promise<RequestedReviewersInfo>>();
const removeReviewRequests = vi.fn<(id: number, body: ReviewersBody) => Promise<ReviewersInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getReviewers: () => getReviewers(),
  getReviewerCandidates: () =>
    Promise.resolve({ items: [candidate('mika', { name: 'Mika Dev' }), candidate('ken'), candidate('core', { kind: 'team', login: 'acme/core' })] }),
  requestReviewers: (id: number, body: ReviewersBody) => requestReviewers(id, body),
  removeReviewRequests: (id: number, body: ReviewersBody) => removeReviewRequests(id, body),
  getDetailsCandidates: () => Promise.resolve({ items: [] }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function candidate(login: string, over: Partial<ReviewerCandidate> = {}): ReviewerCandidate {
  return { kind: 'user', login, name: null, avatar_url: null, suggested_reason: null, recent: false, ...over };
}
function awaiting(login: string, over: Partial<Reviewer> = {}): Reviewer {
  return { kind: 'user', login, name: null, avatar_url: null, state: 'awaiting', as_code_owner: false, is_viewer: false, ...over };
}
function list(rows: Reviewer[] = []): ReviewersInfo {
  return { reviewers: rows, viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 };
}
const DETAILS: DetailsInfo = { assignees: [], labels: [], milestone: null, ...DETAILS_QUIET, viewer_can_edit: true, viewer_can_create_labels: true, viewer_login: 'noi', poll_interval_secs: 0 };
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let unsubscribe: (() => void)[] = [];

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
async function mount(rows: Reviewer[] = [], shown = true) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.reviewers(7), list(rows));
  qc.setQueryData(keys.details(7), DETAILS);
  unsubscribe = [new QueryObserver(qc, { queryKey: keys.reviewers(7), queryFn: () => getReviewers(), staleTime: Infinity }).subscribe(() => undefined)];
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(DetailsPanel, { sessionId: 7, shown })));
  });
  await settle();
}
const section = () => container.querySelector<HTMLElement>('[data-details-section="reviewers"]')!;
const rows = () => [...section().querySelectorAll('li')];
const sendingRows = () => rows().filter((li) => li.getAttribute('aria-busy') === 'true');
const options = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
const toasts = () => useAppStore.getState().toasts.map((t) => `${t.tone}: ${t.text}`);
const byText = (scope: ParentNode, name: string) => [...scope.querySelectorAll('button')].find((b) => b.textContent === name)!;
async function click(el: HTMLElement) {
  await act(async () => el.click());
  await settle();
}
async function request(...picks: number[]) {
  await click(container.querySelector<HTMLElement>('button[aria-label="Request reviewers"]')!);
  for (const i of picks) await click(options()[i]);
  await click(byText(container, 'Request'));
}

beforeEach(() => {
  resetDetailsWrites();
  useAppStore.setState({ toasts: [], language: 'en' });
  for (const m of [getReviewers, requestReviewers, removeReviewRequests]) m.mockReset();
  getReviewers.mockResolvedValue(list());
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  for (const u of unsubscribe) u();
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en' });
});

describe('Reviewers: requesting from the dialog', () => {
  it('closes at once, shows the people and the Team being asked as dimmed ● awaiting rows with a spinner, then plain rows', async () => {
    const call = deferred<RequestedReviewersInfo>();
    requestReviewers.mockReturnValue(call.promise);
    getReviewers.mockResolvedValue(list([awaiting('mika', { name: 'Mika Dev' }), awaiting('acme/core', { kind: 'team' })]));
    await mount();
    await request(0, 2);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(sendingRows().map((r) => r.textContent)).toEqual(['mika●Awaiting', 'acme/core●Awaiting']);
    expect(section().querySelector('[class*="spin"]')).not.toBeNull();
    expect(section().querySelector('[class*="srOnly"][role="status"]')!.textContent).toBe('Requesting…');
    // Opened again: the ones on their way are not offered.
    await click(container.querySelector<HTMLElement>('button[aria-label="Request reviewers"]')!);
    expect(options().map((o) => o.textContent)).toEqual(['ken']);
    await click(byText(container, 'Close') ?? container.querySelector<HTMLElement>('button[aria-label="Close"]')!);
    await act(async () => call.resolve({ ...list([awaiting('mika'), awaiting('acme/core', { kind: 'team' })]), not_added: [] }));
    await settle();
    expect(sendingRows()).toEqual([]);
    expect(rows().map((r) => r.textContent)).toEqual(['mika●Awaiting', 'acme/core●Awaiting']);
    expect(toasts()).toEqual([]);
  });

  it('shows a reviewer who already reviewed as being asked again: her own row dimmed with the spinner, then plain', async () => {
    const call = deferred<RequestedReviewersInfo>();
    requestReviewers.mockReturnValue(call.promise);
    const approved = awaiting('mika', { state: 'approved' });
    getReviewers.mockResolvedValue(list([awaiting('mika')]));
    await mount([approved]);
    await request(0);
    expect(rows()).toHaveLength(1);
    expect(sendingRows().map((r) => r.textContent)).toEqual(['mika✓Approved']);
    expect(sendingRows()[0].querySelector('[class*="spin"]')).not.toBeNull();
    await act(async () => call.resolve({ ...list([awaiting('mika')]), not_added: [] }));
    await settle();
    expect(sendingRows()).toEqual([]);
    expect(rows().map((r) => r.textContent)).toEqual(['mika●Awaiting']);
  });

  it('puts a refusal in the line above the rows with Retry, which asks again', async () => {
    requestReviewers.mockRejectedValueOnce(new ApiError(422, 'Could not resolve to a User'));
    await mount();
    await request(0);
    const alert = section().querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('GitHub refused the review request: Could not resolve to a User');
    expect(sendingRows()).toEqual([]);
    expect(toasts()).toEqual([]);
    requestReviewers.mockResolvedValueOnce({ ...list([awaiting('mika')]), not_added: [] });
    getReviewers.mockResolvedValue(list([awaiting('mika')]));
    await click(byText(alert as HTMLElement, 'Retry'));
    expect(requestReviewers).toHaveBeenLastCalledWith(7, { users: ['mika'], teams: [] });
    expect(section().querySelector('[role="alert"]')).toBeNull();
    expect(rows().map((r) => r.textContent)).toEqual(['mika●Awaiting']);
  });

  it('words any other failure as Failed to request reviews', async () => {
    requestReviewers.mockRejectedValue(new ApiError(502, 'bad gateway'));
    await mount();
    await request(0);
    expect(section().querySelector('[role="alert"]')!.textContent).toContain('Failed to request reviews: bad gateway');
  });

  it('puts what GitHub left out in the same place, without Retry', async () => {
    requestReviewers.mockResolvedValue({ ...list(), not_added: ['ken'] });
    await mount();
    await request(1);
    expect(section().querySelector('[role="status"]:not([class*="srOnly"])')!.textContent).toBe(
      "GitHub didn't add: ken. They may not have access to this repository.",
    );
    expect(section().textContent).not.toContain('Retry');
  });

  it('a failed × and a failed request are one line, the newer one', async () => {
    getReviewers.mockResolvedValue(list([awaiting('zed')]));
    removeReviewRequests.mockRejectedValue(new ApiError(502, 'boom'));
    requestReviewers.mockRejectedValue(new ApiError(422, 'refused'));
    await mount([awaiting('zed')]);
    await click(container.querySelector<HTMLElement>('button[aria-label^="Remove review request"]')!);
    expect(section().querySelector('[role="alert"]')!.textContent).toContain('Failed to request reviews: boom');
    await request(0);
    const alerts = [...section().querySelectorAll('[role="alert"]')];
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toContain('GitHub refused the review request: refused');
  });

  it('raises a danger toast too when the panel is not the one the sidebar shows', async () => {
    requestReviewers.mockRejectedValue(new ApiError(502, 'bad gateway'));
    await mount([], false);
    await request(0);
    expect(toasts()).toEqual(['danger: Failed to request reviews: bad gateway']);
  });

  it('words the line and Retry in Japanese', async () => {
    useAppStore.setState({ language: 'ja' });
    requestReviewers.mockRejectedValue(new ApiError(502, 'bad gateway'));
    await mount();
    await click(container.querySelector<HTMLElement>('button[aria-haspopup="dialog"]')!);
    await click(options()[0]);
    await click([...container.querySelectorAll('button')].find((b) => b.textContent === '依頼する')!);
    expect(section().querySelector('[role="alert"]')!.textContent).toBe('レビューを依頼できませんでした（bad gateway）再試行');
  });
});
