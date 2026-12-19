// @vitest-environment happy-dom
//
// The request dialog (Issue #840, docs/design.md §43 「依頼を足すダイアログ」): Suggestions with their
// reason on an empty input, a debounced search on typed input, the author and the already-awaiting
// left out, several picks sent in one `Request`, and the keys (ArrowDown into the list, Space ticks, Enter decides
// and closes). Closing any way (✕, Escape, the backdrop, `Request`, Enter) sends the ticks once and nothing when none
// are ticked (§54 「複数選択のダイアログを閉じたら反映する」, Issue #1527). `Request` closes the dialog and the request goes on in the background
// (Issue #1247, §54 「送ったら閉じる」): the ones on their way are left out of the candidates, and a failure or
// `not_added` is the Reviewers section's line, a danger toast when no section is on screen (here, none is; the
// section's own line is in `ReviewersPanel.background.dom.test.ts`).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { RequestedReviewersInfo, Reviewer, ReviewerCandidate, ReviewerCandidatesInfo, ReviewersBody, ReviewersInfo } from '../../api/types';
import { resetDetailsWrites, useDetailsWrites } from '../../lib/detailsWrites';
import { useAppStore } from '../../store';
import { Dialog } from '../Dialog/Dialog';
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
function awaiting(login: string): Reviewer {
  return { kind: 'user', login, name: null, avatar_url: null, state: 'awaiting', as_code_owner: false, is_viewer: false };
}
function listInfo(rows: Reviewer[] = []): ReviewersInfo {
  return { reviewers: rows, viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
const onClose = vi.fn();

async function wait(ms: number) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}
async function settle() {
  for (let i = 0; i < 3; i++) await wait(0);
}
async function mount(rows: Reviewer[] = []) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.reviewers(7), listInfo(rows));
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(RequestReviewersDialog, { sessionId: 7, onClose })));
  });
  await settle();
}
const input = () => container.querySelector<HTMLInputElement>('input')!;
const options = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
const optionLogins = () => options().map((o) => o.textContent?.replace(/^✓/, ''));
const toasts = () => useAppStore.getState().toasts.map((t) => `${t.tone}: ${t.text}`);
const requestBtn = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Request')!;

async function type(value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function key(el: Element, k: string) {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });
}

// The Enter that confirms an IME conversion: `isComposing`, or `keyCode` 229 alone (checked like the other inputs).
const IME_ENTERS: [string, KeyboardEventInit][] = [
  ['isComposing', { isComposing: true }],
  ['keyCode 229', { keyCode: 229 }],
];
async function imeEnter(el: Element, init: KeyboardEventInit) {
  const e = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
  await act(async () => void el.dispatchEvent(e));
  return e;
}

beforeEach(() => {
  resetDetailsWrites();
  useAppStore.setState({ toasts: [] });
  getReviewerCandidates.mockReset();
  requestReviewers.mockReset();
  onClose.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('RequestReviewersDialog — candidates', () => {
  it('lists the suggestions under a Suggestions heading, with why each was suggested', async () => {
    getReviewerCandidates.mockResolvedValue({
      items: [
        candidate('mika', { suggested_reason: 'commenter' }),
        candidate('ken', { suggested_reason: 'author' }),
        candidate('both', { suggested_reason: 'both' }),
      ],
    });
    await mount();
    expect(getReviewerCandidates).toHaveBeenCalledWith(7, '', expect.anything());
    expect(container.textContent).toContain('Suggestions');
    const text = options().map((o) => o.textContent);
    expect(text[0]).toContain('Commented on this PR');
    expect(text[1]).toContain('Changed these files');
    expect(text[2]).toContain('Commented on this PR · Changed these files');
  });

  it('searches 250 ms after the last keystroke, with no heading, and a Team as org/slug', async () => {
    getReviewerCandidates.mockImplementation(async (_id, q) => ({
      items: q === '' ? [candidate('mika')] : [candidate('core', { kind: 'team', login: 'acme/core', name: 'Core' })],
    }));
    await mount();
    await type('co');
    await type('cor');
    await wait(100);
    expect(getReviewerCandidates).toHaveBeenCalledTimes(1); // only the suggestions so far
    await wait(250);
    await settle();
    expect(getReviewerCandidates).toHaveBeenLastCalledWith(7, 'cor', expect.anything());
    expect(container.textContent).not.toContain('Suggestions');
    expect(options().map((o) => o.textContent)).toEqual(['acme/coreCore']);
  });

  it('leaves out the PR author and people who already have a pending request', async () => {
    getReviewerCandidates.mockResolvedValue({ items: [candidate('author'), candidate('Waiting'), candidate('mika')] });
    await mount([awaiting('waiting')]);
    expect(optionLogins()).toEqual(['mika']);
  });

  it('says so when there are no suggestions or no matches', async () => {
    getReviewerCandidates.mockResolvedValue({ items: [] });
    await mount();
    expect(container.textContent).toContain('No suggestions.');
    await type('zzz');
    await wait(300);
    await settle();
    expect(container.textContent).toContain('No matches.');
  });

  it('shows a failed read inside the dialog', async () => {
    getReviewerCandidates.mockRejectedValue(new ApiError(502, 'upstream down'));
    await mount();
    expect(container.textContent).toContain('Failed to load candidates: upstream down');
  });
});

describe('RequestReviewersDialog — search', () => {
  it('Enter during the debounce does not tick a candidate of the old list', async () => {
    getReviewerCandidates.mockImplementation(async (_id, q) => ({ items: q === '' ? [candidate('old')] : [candidate('fresh')] }));
    await mount();
    requestReviewers.mockResolvedValue({ ...listInfo(), not_added: [] });
    await type('fr');
    await key(input(), 'Enter');
    expect(requestReviewers).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await wait(300);
    await settle();
    expect(optionLogins()).toEqual(['fresh']);
    await key(input(), 'Enter');
    await settle();
    expect(requestReviewers).toHaveBeenCalledWith(7, { users: ['fresh'], teams: [] });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('is a plain search box and a listbox: no combobox role, options named by login and name', async () => {
    getReviewerCandidates.mockResolvedValue({ items: [candidate('mika', { name: 'Mika Dev' }), candidate('ken')] });
    await mount();
    expect(container.querySelector('[role="combobox"]')).toBeNull();
    expect(input().hasAttribute('aria-controls')).toBe(false);
    expect(input().hasAttribute('aria-expanded')).toBe(false);
    expect(options().map((o) => o.getAttribute('aria-label'))).toEqual(['mika, Mika Dev', 'ken']);
  });

  it('aborts the request of the previous search when the search changes', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    getReviewerCandidates.mockImplementation((_id, _q, signal) => {
      signals.push(signal);
      return new Promise<ReviewerCandidatesInfo>(() => {});
    });
    await mount();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    await type('zz');
    await wait(300);
    await settle();
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
  });
});

describe('RequestReviewersDialog — requesting', () => {
  beforeEach(() => {
    getReviewerCandidates.mockResolvedValue({
      items: [candidate('mika'), candidate('ken'), candidate('core', { kind: 'team', login: 'acme/core' })],
    });
  });

  it('ticks several (aria-selected) and sends them in one request, then closes', async () => {
    requestReviewers.mockResolvedValue({ ...listInfo(), not_added: [] });
    await mount();
    expect(requestBtn().getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      requestBtn().click();
    });
    expect(requestReviewers).not.toHaveBeenCalled();
    await act(async () => {
      options()[0].click();
      options()[2].click();
    });
    expect(options().map((o) => o.getAttribute('aria-selected'))).toEqual(['true', 'false', 'true']);
    await act(async () => {
      requestBtn().click();
    });
    await settle();
    expect(requestReviewers).toHaveBeenCalledTimes(1);
    expect(requestReviewers).toHaveBeenCalledWith(7, { users: ['mika'], teams: ['acme/core'] });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('writes the answer over the cached list', async () => {
    requestReviewers.mockResolvedValue({ ...listInfo([awaiting('mika')]), not_added: [] });
    await mount();
    await act(async () => {
      options()[0].click();
    });
    await act(async () => {
      requestBtn().click();
    });
    await settle();
    expect(qc.getQueryData<ReviewersInfo>(keys.reviewers(7))!.reviewers.map((r) => r.login)).toEqual(['mika']);
  });

  async function pickAndRequest(...indexes: number[]) {
    await act(async () => {
      for (const i of indexes) options()[i].click();
    });
    await act(async () => {
      requestBtn().click();
    });
    await settle();
  }

  it('closes at once while the request is going; the people on their way are left out when it opens again', async () => {
    let done!: (d: RequestedReviewersInfo) => void;
    requestReviewers.mockImplementation(() => new Promise((res) => (done = res)));
    await mount();
    await pickAndRequest(0, 2);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useDetailsWrites.getState().pending[7]?.map((p) => p.change.kind)).toEqual(['reviewers']);
    act(() => root.unmount());
    root = createRoot(container);
    await mount();
    expect(optionLogins()).toEqual(['ken']);
    await act(async () => done({ ...listInfo([awaiting('mika')]), not_added: [] }));
    await settle();
    expect(useDetailsWrites.getState().pending[7]).toBeUndefined();
    expect(toasts()).toEqual([]);
  });

  it('keeps what GitHub left out for the section line (a toast with no section on screen)', async () => {
    requestReviewers.mockResolvedValue({ ...listInfo([awaiting('mika')]), not_added: ['ken'] });
    await mount();
    await pickAndRequest(0, 1);
    expect(onClose).toHaveBeenCalled();
    expect(useDetailsWrites.getState().failures['7:reviewers']).toEqual({ kind: 'notAdded', logins: ['ken'] });
    expect(toasts()).toEqual(["danger: GitHub didn't add: ken. They may not have access to this repository."]);
  });

  it('words a refusal (422) as GitHub refused the review request, with Retry that sends the same picks again', async () => {
    requestReviewers.mockRejectedValueOnce(new ApiError(422, 'Could not resolve to a User'));
    await mount();
    await pickAndRequest(0, 2);
    expect(onClose).toHaveBeenCalled();
    expect(toasts()).toEqual(['danger: GitHub refused the review request: Could not resolve to a User']);
    const failure = useDetailsWrites.getState().failures['7:reviewers'];
    requestReviewers.mockResolvedValueOnce({ ...listInfo([awaiting('mika')]), not_added: [] });
    await act(async () => void (failure?.kind === 'error' && failure.retry?.()));
    await settle();
    expect(requestReviewers).toHaveBeenCalledTimes(2);
    expect(requestReviewers).toHaveBeenLastCalledWith(7, { users: ['mika'], teams: ['acme/core'] });
    expect(useDetailsWrites.getState().failures['7:reviewers']).toBeUndefined();
  });

  it('words any other failure as Failed to request reviews', async () => {
    requestReviewers.mockRejectedValue(new ApiError(502, 'bad gateway'));
    await mount();
    await pickAndRequest(0);
    expect(toasts()).toEqual(['danger: Failed to request reviews: bad gateway']);
  });
});

describe('RequestReviewersDialog — Recent', () => {
  const groups = () => [...container.querySelectorAll<HTMLElement>('[role="group"]')];
  const headingOf = (g: HTMLElement) => container.querySelector(`#${g.getAttribute('aria-labelledby')}`)?.textContent;

  it('splits an empty input into Recent and Suggestions groups inside one listbox, Recent first', async () => {
    getReviewerCandidates.mockResolvedValue({
      items: [
        candidate('ken', { recent: true }),
        candidate('core', { kind: 'team', login: 'acme/core', name: 'Core', recent: true }),
        candidate('mika', { suggested_reason: 'commenter' }),
      ],
    });
    await mount();
    expect(container.querySelectorAll('[role="listbox"]')).toHaveLength(1);
    expect(groups().map(headingOf)).toEqual(['Recent', 'Suggestions']);
    expect(groups().every((g) => g.closest('[role="listbox"]'))).toBe(true);
    expect([...groups()[0].querySelectorAll('[role="option"]')].map((o) => o.textContent)).toEqual(['ken', 'acme/coreCore']);
    const last = [...groups()[1].querySelectorAll('[role="option"]')];
    expect(last.map((o) => o.textContent)).toEqual(['mikaCommented on this PR']);
    expect(options().map((o) => o.getAttribute('data-index'))).toEqual(['0', '1', '2']);
  });

  it('draws a Team in Recent with the Team icon, not an avatar', async () => {
    getReviewerCandidates.mockResolvedValue({ items: [candidate('core', { kind: 'team', login: 'acme/core', name: 'Core', recent: true })] });
    await mount();
    const row = groups()[0].querySelector('[role="option"]')!;
    expect(row.querySelector('svg')).not.toBeNull();
    expect(row.querySelector('img')).toBeNull();
  });

  it('shows the reason on a Recent row too', async () => {
    getReviewerCandidates.mockResolvedValue({ items: [candidate('ken', { recent: true, suggested_reason: 'author' })] });
    await mount();
    expect(options()[0].textContent).toContain('Changed these files');
  });

  it('draws only the heading of the group that has rows', async () => {
    getReviewerCandidates.mockResolvedValue({ items: [candidate('ken', { recent: true })] });
    await mount();
    expect(groups().map(headingOf)).toEqual(['Recent']);
    expect(container.textContent).not.toContain('Suggestions');
    getReviewerCandidates.mockResolvedValue({ items: [candidate('ken')] });
    await type('k');
    await type('');
    await act(async () => {
      await qc.invalidateQueries();
    });
    await settle();
    expect(groups().map(headingOf)).toEqual(['Suggestions']);
    expect(container.textContent).not.toContain('Recent');
  });

  it('has no groups or Recent heading in a search', async () => {
    getReviewerCandidates.mockImplementation(async () => ({ items: [candidate('ken', { recent: true })] }));
    await mount();
    expect(groups().map(headingOf)).toEqual(['Recent']);
    await type('ke');
    await wait(300);
    await settle();
    expect(groups()).toHaveLength(0);
    expect(container.textContent).not.toContain('Recent');
    expect(optionLogins()).toEqual(['ken']);
  });

  it('moves with the arrows across the groups', async () => {
    getReviewerCandidates.mockResolvedValue({ items: [candidate('ken', { recent: true }), candidate('mika')] });
    await mount();
    await key(input(), 'ArrowDown');
    expect(document.activeElement).toBe(options()[0]);
    await key(options()[0], 'ArrowDown');
    expect(document.activeElement).toBe(options()[1]);
    await key(options()[1], 'ArrowUp');
    expect(document.activeElement).toBe(options()[0]);
  });
});

describe('RequestReviewersDialog — keyboard', () => {
  beforeEach(() => {
    getReviewerCandidates.mockResolvedValue({ items: [candidate('mika'), candidate('ken')] });
  });

  it('ArrowDown moves into the list, arrows move between options, ArrowUp from the first returns to the input', async () => {
    await mount();
    await key(input(), 'ArrowDown');
    expect(document.activeElement).toBe(options()[0]);
    await key(options()[0], 'ArrowDown');
    expect(document.activeElement).toBe(options()[1]);
    await key(options()[1], 'ArrowUp');
    await key(options()[0], 'ArrowUp');
    expect(document.activeElement).toBe(input());
  });

  it('Space toggles an option and does not close', async () => {
    await mount();
    await key(input(), 'ArrowDown');
    await key(options()[0], ' ');
    expect(options()[0].getAttribute('aria-selected')).toBe('true');
    await key(options()[0], ' ');
    expect(options()[0].getAttribute('aria-selected')).toBe('false');
    expect(onClose).not.toHaveBeenCalled();
    expect(requestReviewers).not.toHaveBeenCalled();
  });

  it('Enter on an option ticks it and sends it with the ticks, then closes', async () => {
    requestReviewers.mockResolvedValue({ ...listInfo(), not_added: [] });
    await mount();
    await key(options()[1], ' ');
    await key(options()[0], 'Enter');
    await settle();
    expect(requestReviewers).toHaveBeenCalledTimes(1);
    expect(requestReviewers).toHaveBeenCalledWith(7, { users: ['ken', 'mika'], teams: [] });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Enter on a ticked option keeps it ticked, sends the ticks, and closes', async () => {
    requestReviewers.mockResolvedValue({ ...listInfo(), not_added: [] });
    await mount();
    await key(options()[0], ' ');
    await key(options()[0], 'Enter');
    await settle();
    expect(requestReviewers).toHaveBeenCalledTimes(1);
    expect(requestReviewers).toHaveBeenCalledWith(7, { users: ['mika'], teams: [] });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Enter in the input sends the first candidate when nothing is picked, and the ticks when some are', async () => {
    requestReviewers.mockResolvedValue({ ...listInfo(), not_added: [] });
    await mount();
    await key(input(), 'Enter');
    await settle();
    expect(requestReviewers).toHaveBeenCalledTimes(1);
    expect(requestReviewers).toHaveBeenCalledWith(7, { users: ['mika'], teams: [] });
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    root = createRoot(container);
    requestReviewers.mockClear();
    onClose.mockClear();
    await mount();
    await key(options()[1], ' ');
    await key(input(), 'Enter');
    await settle();
    expect(requestReviewers).toHaveBeenCalledTimes(1);
    expect(requestReviewers).toHaveBeenCalledWith(7, { users: ['ken'], teams: [] });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(IME_ENTERS)('the Enter confirming an IME conversion (%s) neither ticks the first candidate nor sends', async (_name, init) => {
    requestReviewers.mockResolvedValue({ ...listInfo(), not_added: [] });
    await mount();
    const e = await imeEnter(input(), init);
    expect(e.defaultPrevented).toBe(false);
    expect(options()[0].getAttribute('aria-selected')).not.toBe('true');
    await key(options()[0], ' ');
    expect(options()[0].getAttribute('aria-selected')).toBe('true');
    await imeEnter(input(), init);
    await settle();
    expect(requestReviewers).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(options()[0].getAttribute('aria-selected')).toBe('true');
    expect(options().slice(1).every((o) => o.getAttribute('aria-selected') !== 'true')).toBe(true);
    await key(input(), 'Enter');
    await settle();
    expect(requestReviewers).toHaveBeenCalledWith(7, { users: ['mika'], teams: [] });
  });

  it('Escape with nothing ticked closes and sends nothing', async () => {
    await mount();
    await key(document.body, 'Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(requestReviewers).not.toHaveBeenCalled();
  });

  const closers: [string, () => Promise<void>][] = [
    ['Escape', () => key(document.body, 'Escape')],
    ['the ✕', () => act(async () => container.querySelector<HTMLElement>('[aria-label="Close"], button[class*="close" i]')!.click())],
    [
      'the backdrop',
      () =>
        act(async () => {
          const backdrop = container.querySelector<HTMLElement>('[data-modal-layer]')!;
          backdrop.dispatchEvent(new Event('pointerdown', { bubbles: true }));
          backdrop.click();
        }),
    ],
    ['the Request button', () => act(async () => requestBtn().click())],
  ];
  it.each(closers)('closing with %s sends the ticks once', async (_how, close) => {
    requestReviewers.mockResolvedValue({ ...listInfo(), not_added: [] });
    await mount();
    await key(options()[0], ' ');
    await close();
    await settle();
    expect(requestReviewers).toHaveBeenCalledTimes(1);
    expect(requestReviewers).toHaveBeenCalledWith(7, { users: ['mika'], teams: [] });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(closers.slice(0, 3))('closing with %s with nothing ticked sends nothing', async (_how, close) => {
    await mount();
    await close();
    await settle();
    expect(requestReviewers).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('the Request button with nothing ticked does nothing and does not close', async () => {
    await mount();
    await act(async () => requestBtn().click());
    expect(requestReviewers).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('leaves out of the send (and the count) a pick that has been requested since it was ticked', async () => {
    requestReviewers.mockResolvedValue({ ...listInfo(), not_added: [] });
    await mount();
    await key(options()[0], ' '); // mika
    await key(options()[1], ' '); // ken
    expect(container.textContent).toContain('2 selected');
    await act(async () => qc.setQueryData(keys.reviewers(7), listInfo([awaiting('mika')])));
    await settle();
    expect(container.textContent).toContain('1 selected');
    await key(document.body, 'Escape');
    await settle();
    expect(requestReviewers).toHaveBeenCalledTimes(1);
    expect(requestReviewers).toHaveBeenCalledWith(7, { users: ['ken'], teams: [] });
  });

  it('sends nothing when every pick has been requested since', async () => {
    await mount();
    await key(options()[0], ' ');
    await act(async () => qc.setQueryData(keys.reviewers(7), listInfo([awaiting('mika')])));
    await settle();
    await key(document.body, 'Escape');
    await settle();
    expect(requestReviewers).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Enter in the input with nothing ticked does nothing while the search is being fetched', async () => {
    getReviewerCandidates.mockImplementation((_id, q) =>
      q === '' ? Promise.resolve({ items: [candidate('mika')] }) : new Promise(() => {}),
    );
    await mount();
    await type('ze');
    await wait(300);
    await key(input(), 'Enter');
    await settle();
    expect(requestReviewers).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('unmounting without a close sends nothing', async () => {
    await mount();
    await key(options()[0], ' ');
    act(() => root.unmount());
    root = createRoot(container);
    await settle();
    expect(requestReviewers).not.toHaveBeenCalled();
  });
});

describe('RequestReviewersDialog on the shared Dialog (docs/design.md §48)', () => {
  const press = async (init: KeyboardEventInit) => {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    await act(async () => void document.dispatchEvent(e));
    return e;
  };

  it('closes on Escape, but not during IME composition or under another dialog', async () => {
    getReviewerCandidates.mockResolvedValue({ items: [], truncated: false } as unknown as ReviewerCandidatesInfo);
    await mount();
    await press({ key: 'Escape', isComposing: true });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const above = createRoot(host);
    await act(async () => above.render(createElement(Dialog, { title: 'above', onClose: () => {} })));
    await press({ key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => above.unmount());
    host.remove();
    await press({ key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps a key pressed on a candidate from the window listeners (the sidebar shortcuts)', async () => {
    getReviewerCandidates.mockResolvedValue({ items: [candidate('alice')], truncated: false } as unknown as ReviewerCandidatesInfo);
    await mount();
    const seen = vi.fn();
    window.addEventListener('keydown', seen);
    await key(options()[0]!, 'b');
    window.removeEventListener('keydown', seen);
    expect(seen).not.toHaveBeenCalled();
  });

  it('keeps Tab inside the dialog', async () => {
    getReviewerCandidates.mockResolvedValue({ items: [], truncated: false } as unknown as ReviewerCandidatesInfo);
    await mount();
    (document.activeElement as HTMLElement).blur();
    const e = await press({ key: 'Tab' });
    expect(e.defaultPrevented).toBe(true);
    expect(container.querySelector('[role="dialog"]')!.contains(document.activeElement)).toBe(true);
  });
});
