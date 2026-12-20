// @vitest-environment happy-dom
//
// The Reviewers panel body (Issue #840, docs/design.md §43 「行」): the rows in the server's order
// with their state, `ⓒ`, the Team icon; `×` on an awaiting row and `↻` on a reviewed one (never
// on a Bot, a hidden Team, the viewer's own row, or without permission); a running row's buttons
// disabled; the answer of a POST / DELETE replaces the cached list; a failure is one line above the list.
// With permission every row keeps the `.actions` slot (empty where there is no action), without it none does,
// so the state labels' right edges line up (Issue #1176; happy-dom cannot measure, so the structure is checked).
// `ReviewersPanel` reads the cache `SidebarPanels` fills, so the tests seed it.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { RequestedReviewersInfo, Reviewer, ReviewersBody, ReviewersInfo } from '../../api/types';
import { ReviewersPanel } from './ReviewersPanel';

vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const requestReviewers = vi.fn<(id: number, body: ReviewersBody) => Promise<RequestedReviewersInfo>>();
const removeReviewRequests = vi.fn<(id: number, body: ReviewersBody) => Promise<ReviewersInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  requestReviewers: (id: number, body: ReviewersBody) => requestReviewers(id, body),
  removeReviewRequests: (id: number, body: ReviewersBody) => removeReviewRequests(id, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function reviewer(over: Partial<Reviewer> = {}): Reviewer {
  return { kind: 'user', login: 'mika', name: 'Mika', avatar_url: null, state: 'awaiting', as_code_owner: false, is_viewer: false, ...over };
}
function info(rows: Reviewer[], over: Partial<ReviewersInfo> = {}): ReviewersInfo {
  return { reviewers: rows, viewer_can_request: true, author_login: 'author', poll_interval_secs: 0, ...over };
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
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('button')].map((b) => b.getAttribute('aria-label'));

beforeEach(() => {
  requestReviewers.mockReset();
  removeReviewRequests.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('ReviewersPanel — rows', () => {
  it('lists the rows in the given order with their state labels', async () => {
    await mount(
      info([
        reviewer({ login: 'a', state: 'awaiting' }),
        reviewer({ login: 'b', state: 'changes_requested' }),
        reviewer({ login: 'c', state: 'approved' }),
        reviewer({ login: 'd', state: 'commented' }),
      ]),
    );
    const rows = [...container.querySelectorAll('li')].map((li) => li.textContent);
    expect(rows).toEqual(['a●Awaiting', 'b✕Changes requested', 'c✓Approved', 'dCommented']);
  });

  it('marks a CODEOWNERS request with ⓒ and its title', async () => {
    await mount(info([reviewer({ as_code_owner: true })]));
    const mark = container.querySelector('[title="Requested as a code owner"]');
    expect(mark?.textContent).toBe('ⓒ');
  });

  it('shows a Team by org/slug with a person icon instead of an avatar', async () => {
    await mount(info([reviewer({ kind: 'team', login: 'acme/core', name: 'Core', avatar_url: null })]));
    const li = container.querySelector('li')!;
    expect(li.textContent).toContain('acme/core');
    expect(li.querySelector('img')).toBeNull();
    expect(li.querySelector('svg')).not.toBeNull();
  });

  it('names a hidden Team without a login "Team (not visible)", and an Enterprise one by its slug', async () => {
    await mount(
      info([
        reviewer({ kind: 'hidden_team', login: '' }),
        reviewer({ kind: 'hidden_team', login: '' }),
        reviewer({ kind: 'hidden_team', login: 'ent/platform' }),
      ]),
    );
    const rows = [...container.querySelectorAll('li')].map((li) => li.textContent);
    expect(rows).toEqual(['Team (not visible)●Awaiting', 'Team (not visible)●Awaiting', 'ent/platform●Awaiting']);
  });

  it('shows the empty state', async () => {
    await mount(info([]));
    expect(container.textContent).toBe('No reviewers');
  });

  it('shows the GitHub message when the first read failed, and loading before', async () => {
    await mount(null);
    expect(container.textContent).toBe('Loading reviewers…');
    qc.setQueryDefaults(keys.reviewers(7), { retry: false });
    await act(async () => {
      await qc.fetchQuery({ queryKey: keys.reviewers(7), queryFn: () => Promise.reject(new ApiError(403, 'Resource not accessible')) }).catch(() => undefined);
    });
    await settle();
    expect(container.textContent).toBe('Failed to load reviewers: Resource not accessible');
  });
});

describe('ReviewersPanel — action slot', () => {
  const rows = () => [...container.querySelectorAll('li')];
  const slots = (li: Element) => li.querySelectorAll('[class*="actions"]');

  it('keeps an (empty) slot on rows without an action when the viewer can request', async () => {
    await mount(
      info([
        reviewer({ login: 'a', state: 'awaiting' }),
        reviewer({ kind: 'bot', login: 'copilot', state: 'commented' }),
        reviewer({ kind: 'hidden_team', login: '' }),
        reviewer({ login: 'me', state: 'approved', is_viewer: true }),
      ]),
    );
    expect(rows().map((li) => slots(li).length)).toEqual([1, 1, 1, 1]);
    expect(rows().map((li) => slots(li)[0]!.childElementCount)).toEqual([1, 0, 0, 0]);
    expect(rows().map((li) => slots(li)[0]!.getAttribute('aria-hidden'))).toEqual([null, 'true', 'true', 'true']);
  });

  it('puts no slot on any row without permission', async () => {
    await mount(info([reviewer({ login: 'a' }), reviewer({ login: 'b', state: 'approved' })], { viewer_can_request: false }));
    expect(rows().map((li) => slots(li).length)).toEqual([0, 0]);
  });
});

describe('ReviewersPanel — actions', () => {
  it('gives × to awaiting rows and ↻ to reviewed ones, with the spelled-out labels', async () => {
    await mount(
      info([
        reviewer({ login: 'a', state: 'awaiting' }),
        reviewer({ login: 'b', state: 'approved' }),
        reviewer({ login: 'c', state: 'commented' }),
        reviewer({ kind: 'team', login: 'acme/core', state: 'changes_requested' }),
      ]),
    );
    expect(buttons()).toEqual([
      'Remove review request from a',
      'Re-request review from b',
      'Re-request review from c',
      'Re-request review from acme/core',
    ]);
  });

  it('gives no action to a Bot or a hidden Team, nor ↻ to the viewer’s own row (but × stays)', async () => {
    await mount(
      info([
        reviewer({ kind: 'bot', login: 'copilot', state: 'awaiting' }),
        reviewer({ kind: 'bot', login: 'copilot2', state: 'approved' }),
        reviewer({ kind: 'hidden_team', login: '' }),
        reviewer({ login: 'me', state: 'approved', is_viewer: true }),
        reviewer({ login: 'me2', state: 'awaiting', is_viewer: true }),
      ]),
    );
    expect(buttons()).toEqual(['Remove review request from me2']);
  });

  it('gives no action at all when the viewer cannot request', async () => {
    await mount(info([reviewer({ state: 'awaiting' }), reviewer({ login: 'b', state: 'approved' })], { viewer_can_request: false }));
    expect(buttons()).toEqual([]);
  });

  it('× sends just that user to DELETE and the answer replaces the cached list', async () => {
    removeReviewRequests.mockResolvedValue(info([reviewer({ login: 'b', state: 'approved' })]));
    await mount(info([reviewer({ login: 'a' }), reviewer({ login: 'b', state: 'approved' })]));
    await act(async () => {
      button('Remove review request from a')!.click();
    });
    await settle();
    expect(removeReviewRequests).toHaveBeenCalledWith(7, { users: ['a'], teams: [] });
    expect(qc.getQueryData<ReviewersInfo>(keys.reviewers(7))!.reviewers.map((r) => r.login)).toEqual(['b']);
    expect([...container.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['b✓Approved']);
  });

  it('↻ on a Team sends the Team to POST', async () => {
    requestReviewers.mockResolvedValue({ ...info([reviewer({ kind: 'team', login: 'acme/core', state: 'awaiting' })]), not_added: [] });
    await mount(info([reviewer({ kind: 'team', login: 'acme/core', state: 'approved' })]));
    await act(async () => {
      button('Re-request review from acme/core')!.click();
    });
    await settle();
    expect(requestReviewers).toHaveBeenCalledWith(7, { users: [], teams: ['acme/core'] });
    expect(buttons()).toEqual(['Remove review request from acme/core']);
  });

  it('disables the running row’s button until the call settles', async () => {
    let finish!: (v: ReviewersInfo) => void;
    removeReviewRequests.mockReturnValue(new Promise<ReviewersInfo>((r) => (finish = r)));
    await mount(info([reviewer({ login: 'a' }), reviewer({ login: 'b' })]));
    await act(async () => {
      button('Remove review request from a')!.click();
    });
    expect(button('Remove review request from a')!.getAttribute('aria-disabled')).toBe('true');
    expect(button('Remove review request from b')!.getAttribute('aria-disabled')).toBe('false');
    // Still focusable, but a second press does nothing.
    await act(async () => {
      button('Remove review request from a')!.click();
    });
    expect(removeReviewRequests).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish(info([reviewer({ login: 'b' })]));
    });
    await settle();
    expect(button('Remove review request from a')).toBeNull();
  });

  it('puts a refused request above the list and leaves the rows alone', async () => {
    requestReviewers.mockRejectedValue(new ApiError(422, 'Review cannot be requested from pull request author'));
    await mount(info([reviewer({ login: 'a', state: 'approved' })]));
    await act(async () => {
      button('Re-request review from a')!.click();
    });
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'GitHub refused the review request: Review cannot be requested from pull request author',
    );
    expect(button('Re-request review from a')!.getAttribute('aria-disabled')).toBe('false');
  });

  it('does not take the focus back after the reader moved it outside the panel', async () => {
    let finish!: (v: ReviewersInfo) => void;
    removeReviewRequests.mockReturnValue(new Promise<ReviewersInfo>((r) => (finish = r)));
    await mount(info([reviewer({ login: 'a' })]));
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    const btn = button('Remove review request from a')!;
    btn.focus();
    await act(async () => {
      btn.click();
    });
    outside.focus();
    await act(async () => {
      finish(info([]));
    });
    await settle();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it('keeps the focus on the pressed button while it runs, and moves it to the list when the row is gone', async () => {
    let finish!: (v: ReviewersInfo) => void;
    removeReviewRequests.mockReturnValue(new Promise<ReviewersInfo>((r) => (finish = r)));
    await mount(info([reviewer({ login: 'a' })]));
    const btn = button('Remove review request from a')!;
    btn.focus();
    await act(async () => {
      btn.click();
    });
    expect(document.activeElement).toBe(btn);
    await act(async () => {
      finish(info([]));
    });
    await settle();
    expect(document.activeElement).toBe(container.firstElementChild);
  });

  it('words any other failure plainly, and clears it on the next try', async () => {
    removeReviewRequests.mockRejectedValueOnce(new ApiError(502, 'bad gateway'));
    removeReviewRequests.mockResolvedValueOnce(info([]));
    await mount(info([reviewer({ login: 'a' })]));
    await act(async () => {
      button('Remove review request from a')!.click();
    });
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Failed to request reviews: bad gateway');
    await act(async () => {
      button('Remove review request from a')!.click();
    });
    await settle();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
