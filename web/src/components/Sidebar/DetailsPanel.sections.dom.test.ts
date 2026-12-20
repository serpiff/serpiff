// @vitest-environment happy-dom
//
// The Development, Notifications, Participants and Lock conversation sections of the Details panel (Issue #1057,
// docs/design.md §56): the rows (colour, other-repository form, `+N more`, titles), the subscription button and
// the focus it keeps, the missing notifications scope, the Lock line, the lock dialog (it closes when `Lock
// conversation` is pressed and the lock goes on in the background: `Locking…` in the section, a failure as its
// line with `Retry`; Issue #1247, §54 「送ったら閉じる」), and the Japanese words.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { apiErrorWithCode } from '../../api/apiErrorWithCode';
import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { DetailsDevelopmentIssue, DetailsInfo, LockReason, ReviewersInfo } from '../../api/types';
import { DETAILS_QUIET } from '../../testing/detailsQuiet';
import { resetDetailsWrites } from '../../lib/detailsWrites';
import { useAppStore } from '../../store';
import { DetailsPanel } from './DetailsPanel';

vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const setSubscription = vi.fn<(id: number, state: 'subscribed' | 'unsubscribed') => Promise<DetailsInfo>>();
const setLock = vi.fn<(id: number, locked: boolean, reason: LockReason | null) => Promise<DetailsInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  setSubscription: (id: number, state: 'subscribed' | 'unsubscribed') => setSubscription(id, state),
  setLock: (id: number, locked: boolean, reason: LockReason | null) => setLock(id, locked, reason),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REVIEWERS: ReviewersInfo = { reviewers: [], viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 };
function details(over: Partial<DetailsInfo> = {}): DetailsInfo {
  return { assignees: [], labels: [], milestone: null, ...DETAILS_QUIET, viewer_can_edit: true, viewer_can_create_labels: true, viewer_login: 'noi', poll_interval_secs: 0, ...over };
}
function issue(number: number, over: Partial<DetailsDevelopmentIssue> = {}): DetailsDevelopmentIssue {
  return { number, title: `Issue ${number}`, url: `https://github.com/noi/serpiff/issues/${number}`, state: 'open', state_reason: null, repo: 'noi/serpiff', ...over };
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
async function mount(data: DetailsInfo) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.details(7), data);
  qc.setQueryData(keys.reviewers(7), REVIEWERS);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(DetailsPanel, { sessionId: 7, shown: true })));
  });
  await settle();
}
const section = (id: string) => container.querySelector<HTMLElement>(`[data-details-section="${id}"]`)!;
/** The text of a section without its heading. */
const body = (id: string) => (section(id).textContent ?? '').slice(section(id).querySelector('h3')?.textContent?.length ?? 0);
/** The Lock line itself, without the hidden live region. */
const lockLine = () => section('lock').querySelector('[class*="lockLine"]')!.textContent;
const buttonIn = (el: HTMLElement, text: string) => [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === text) ?? null;
const click = async (el: HTMLElement) => {
  await act(async () => el.click());
  await settle();
};
const cached = () => qc.getQueryData<DetailsInfo>(keys.details(7))!;
const key = async (el: Element, k: string) => {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });
  await settle();
};

beforeEach(() => {
  resetDetailsWrites();
  useAppStore.setState({ toasts: [] });
  setSubscription.mockReset();
  setLock.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en' });
});

describe('Development', () => {
  it('draws the icon colour by state and reason, a closed Issue with no reason purple', async () => {
    await mount(
      details({
        development: {
          repo: 'noi/serpiff',
          issues: [
            issue(1),
            issue(2, { state: 'closed', state_reason: 'completed' }),
            issue(3, { state: 'closed', state_reason: 'not_planned' }),
            issue(4, { state: 'closed', state_reason: 'duplicate' }),
            issue(5, { state: 'closed', state_reason: null }),
          ],
          total_count: 5,
        },
      }),
    );
    const colors = [...section('development').querySelectorAll<HTMLElement>('li > a > span:first-child')].map((s) => s.style.color);
    expect(colors).toEqual(['var(--ok)', 'var(--merged)', 'var(--text-faint)', 'var(--text-faint)', 'var(--merged)']);
  });

  it('writes `#N title`, the repository in front for another repository, the full title as title, and links out', async () => {
    await mount(
      details({
        development: {
          repo: 'noi/serpiff',
          issues: [issue(10, { title: 'A very long title '.repeat(5) }), issue(7, { repo: 'acme/api', url: 'https://github.com/acme/api/issues/7' })],
          total_count: 2,
        },
      }),
    );
    const rows = [...section('development').querySelectorAll('li')];
    expect(rows.map((r) => r.textContent)).toEqual([`#10 ${'A very long title '.repeat(5)}`, 'acme/api#7 Issue 7']);
    expect(rows[0].title).toBe('A very long title '.repeat(5));
    expect(rows[1].querySelector('a')!.getAttribute('href')).toBe('https://github.com/acme/api/issues/7');
    expect(section('development').querySelector('button')).toBeNull();
  });

  it('says +N more past the 20 shown (not a link), and None yet when empty', async () => {
    const issues = Array.from({ length: 20 }, (_, i) => issue(i + 1));
    await mount(details({ development: { repo: 'noi/serpiff', issues, total_count: 27 } }));
    expect(section('development').querySelectorAll('li')).toHaveLength(20);
    const more = [...section('development').querySelectorAll('div')].find((d) => d.textContent === '+7 more')!;
    expect(more.querySelector('a')).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await mount(details());
    expect(body('development')).toBe('None yet');
  });
});

describe('Development — which repository', () => {
  it('compares the Issue repository with the server repo ignoring case, and writes any other in full', async () => {
    await mount(
      details({
        development: {
          repo: 'Noi/SerpIff',
          issues: [issue(1, { repo: 'noi/serpiff' }), issue(2, { repo: 'NOI/SERPIFF' }), issue(3, { repo: 'noi/other' })],
          total_count: 3,
        },
      }),
    );
    expect([...section('development').querySelectorAll('li')].map((r) => r.textContent)).toEqual(['#1 Issue 1', '#2 Issue 2', 'noi/other#3 Issue 3']);
  });

  it('says how many are hidden, not None yet, when no row can be shown but the total is not 0', async () => {
    await mount(details({ development: { repo: 'noi/serpiff', issues: [], total_count: 3 } }));
    expect(body('development')).toBe('+3 more');
  });
});

describe('Participants', () => {
  it('shows the count after the name, avatars titled by login (and name), and +N past the 100 shown', async () => {
    const users = Array.from({ length: 100 }, (_, i) => ({ login: `u${i}`, name: i === 0 ? 'Zero' : null, avatar_url: null }));
    await mount(details({ participants: { users, total_count: 130 } }));
    expect(section('participants').querySelector('h3')!.textContent).toBe('Participants 130');
    const titles = [...section('participants').querySelectorAll('[title]')].map((e) => e.getAttribute('title'));
    expect(titles).toHaveLength(100);
    expect(titles[0]).toBe('u0 (Zero)');
    expect(titles[1]).toBe('u1');
    expect(body('participants')).toContain('+30');
  });

  it('says +N, not None yet, when no avatar can be shown but the total is not 0', async () => {
    await mount(details({ participants: { users: [], total_count: 4 } }));
    expect(body('participants')).toBe('+4');
  });

  it('says None yet for nobody', async () => {
    await mount(details());
    expect(body('participants')).toContain('None yet');
  });
});

describe('Notifications', () => {
  it.each([
    ['subscribed', "You're receiving notifications from this pull request.", 'Unsubscribe'],
    ['unsubscribed', "You're only notified when participating or @mentioned.", 'Subscribe'],
    ['ignored', "You're ignoring notifications from this repository.", 'Subscribe'],
  ] as const)('%s: the sentence and the %s button', async (state, text, label) => {
    await mount(details({ subscription: { state, viewer_can_subscribe: true } }));
    expect(body('notifications')).toBe(`${text}${label}`);
  });

  it('draws no button when the viewer cannot subscribe, even a viewer who can edit', async () => {
    await mount(details({ subscription: { state: 'unsubscribed', viewer_can_subscribe: false } }));
    expect(section('notifications').querySelector('button')).toBeNull();
  });

  it('draws the button for a viewer who cannot edit', async () => {
    await mount(details({ viewer_can_edit: false }));
    expect(buttonIn(section('notifications'), 'Subscribe')).not.toBeNull();
  });

  it('sends subscribed / unsubscribed and keeps the focus on the same button as its label changes', async () => {
    setSubscription.mockImplementation((_id, state) => Promise.resolve(details({ subscription: { state, viewer_can_subscribe: true } })));
    await mount(details());
    const button = buttonIn(section('notifications'), 'Subscribe')!;
    act(() => button.focus());
    await click(button);
    expect(setSubscription).toHaveBeenLastCalledWith(7, 'subscribed');
    expect(cached().subscription.state).toBe('subscribed');
    expect(buttonIn(section('notifications'), 'Unsubscribe')).toBe(button);
    expect(document.activeElement).toBe(button);
    await click(button);
    expect(setSubscription).toHaveBeenLastCalledWith(7, 'unsubscribed');
    expect(buttonIn(section('notifications'), 'Subscribe')).toBe(button);
    expect(document.activeElement).toBe(button);
  });

  it('disables the button while it runs (a second press sends nothing)', async () => {
    let resolve!: (d: DetailsInfo) => void;
    setSubscription.mockReturnValue(new Promise<DetailsInfo>((r) => (resolve = r)));
    await mount(details());
    const button = buttonIn(section('notifications'), 'Subscribe')!;
    await click(button);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    await click(button);
    expect(setSubscription).toHaveBeenCalledTimes(1);
    await act(async () => resolve(details({ subscription: { state: 'subscribed', viewer_can_subscribe: true } })));
    await settle();
    expect(button.getAttribute('aria-disabled')).not.toBe('true');
  });

  it('shows a failure as one line in the section', async () => {
    setSubscription.mockRejectedValue(new ApiError(500, 'boom'));
    await mount(details());
    await click(buttonIn(section('notifications'), 'Subscribe')!);
    expect(section('notifications').querySelector('[role="alert"]')!.textContent).toBe('Failed to update the pull request: boom');
  });

  it('a 403 notifications_scope puts the scope line and the command in the section instead', async () => {
    setSubscription.mockRejectedValue(apiErrorWithCode(403, 'the GitHub token lacks the notifications scope', 'notifications_scope', 'gh'));
    await mount(details());
    await click(buttonIn(section('notifications'), 'Subscribe')!);
    const s = section('notifications');
    expect(s.textContent).toContain('Needs the notifications scope to change notifications.');
    expect(s.querySelector('code')!.textContent).toBe('gh auth refresh -s project,notifications');
    expect(s.querySelector('[role="alert"]')).toBeNull();
  });

  it('says to add the scope to GITHUB_TOKEN for an env token, with no command', async () => {
    setSubscription.mockRejectedValue(apiErrorWithCode(403, 'the GitHub token lacks the notifications scope', 'notifications_scope', 'env'));
    await mount(details());
    await click(buttonIn(section('notifications'), 'Subscribe')!);
    expect(body('notifications')).toContain('Add the notifications scope to GITHUB_TOKEN.');
    expect(section('notifications').querySelector('code')).toBeNull();
  });
});

describe('Lock conversation', () => {
  const dialog = () => container.querySelector<HTMLElement>('[role="dialog"]');
  const radio = (name: string) => [...dialog()!.querySelectorAll<HTMLElement>('[role="radio"]')].find((r) => r.textContent === name)!;

  it('draws a Lock conversation button with no heading, and nothing at all for a viewer who cannot edit', async () => {
    await mount(details());
    expect(section('lock').querySelector('h3')).toBeNull();
    expect(buttonIn(section('lock'), 'Lock conversation')).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await mount(details({ viewer_can_edit: false }));
    expect(container.querySelector('[data-details-section="lock"]')).toBeNull();
  });

  it.each([
    ['off_topic', 'Locked as off-topic'],
    ['too_heated', 'Locked as too heated'],
    ['resolved', 'Locked as resolved'],
    ['spam', 'Locked as spam'],
    [null, 'Locked'],
  ] as const)('locked (%s) says %s with an Unlock button', async (reason, text) => {
    await mount(details({ lock: { locked: true, reason } }));
    expect(body('lock')).toBe(`${text}Unlock conversation`);
  });

  it('shows only the state to a viewer who cannot edit', async () => {
    await mount(details({ viewer_can_edit: false, lock: { locked: true, reason: 'spam' } }));
    expect(body('lock')).toBe('Locked as spam');
    expect(section('lock').querySelector('button')).toBeNull();
  });

  it('opens the dialog (No reason chosen), sends the chosen reason, shows Locking…, and closes on success', async () => {
    let resolve!: (d: DetailsInfo) => void;
    setLock.mockReturnValue(new Promise<DetailsInfo>((r) => (resolve = r)));
    await mount(details());
    await click(buttonIn(section('lock'), 'Lock conversation')!);
    expect(dialog()!.textContent).toContain('Lock conversation on this pull request');
    expect(dialog()!.textContent).toContain("Other users can't add new comments to this pull request.");
    expect([...dialog()!.querySelectorAll('[role="radio"]')].map((r) => r.textContent)).toEqual(['No reason', 'Off-topic', 'Too heated', 'Resolved', 'Spam']);
    expect(radio('No reason').getAttribute('aria-checked')).toBe('true');
    await click(radio('Too heated'));
    expect(radio('Too heated').getAttribute('aria-checked')).toBe('true');
    await click(buttonIn(dialog()!, 'Lock conversation')!);
    expect(setLock).toHaveBeenCalledWith(7, true, 'too_heated');
    expect(dialog()).toBeNull(); // closed at once; the lock goes on
    expect(lockLine()).toBe('Locking…Lock conversation'); // (the hidden live region says it too)
    expect(section('lock').querySelector('[class*="spin"]')).not.toBeNull();
    expect(buttonIn(section('lock'), 'Lock conversation')!.getAttribute('aria-disabled')).toBe('true');
    await act(async () => resolve(details({ lock: { locked: true, reason: 'too_heated' } })));
    await settle();
    expect(dialog()).toBeNull();
    expect(body('lock')).toBe('Locked as too heatedUnlock conversation');
  });

  it('closes at once even while the lock is going out; Esc and Cancel work as before', async () => {
    setLock.mockReturnValue(new Promise<DetailsInfo>(() => {}));
    await mount(details());
    await click(buttonIn(section('lock'), 'Lock conversation')!);
    await click(buttonIn(dialog()!, 'Lock conversation')!);
    expect(dialog()).toBeNull();
    expect(setLock).toHaveBeenCalledTimes(1);
    // A second press while it goes out sends nothing.
    await click(buttonIn(section('lock'), 'Lock conversation')!);
    expect(dialog()).toBeNull();
    expect(setLock).toHaveBeenCalledTimes(1);
  });

  it('after a successful lock the focus returns to the same button, now Unlock conversation', async () => {
    setLock.mockResolvedValue(details({ lock: { locked: true, reason: null } }));
    await mount(details());
    const button = buttonIn(section('lock'), 'Lock conversation')!;
    act(() => button.focus());
    await click(button);
    await click(buttonIn(dialog()!, 'Lock conversation')!);
    expect(dialog()).toBeNull();
    expect(buttonIn(section('lock'), 'Unlock conversation')).toBe(button);
    expect(document.activeElement).toBe(button);
  });

  it('sends no reason by default', async () => {
    setLock.mockResolvedValue(details({ lock: { locked: true, reason: null } }));
    await mount(details());
    await click(buttonIn(section('lock'), 'Lock conversation')!);
    await click(buttonIn(dialog()!, 'Lock conversation')!);
    expect(setLock).toHaveBeenCalledWith(7, true, null);
    expect(body('lock')).toBe('LockedUnlock conversation');
  });

  it('puts a failed lock in the line above the section with Retry, which sends the same reason again', async () => {
    setLock.mockRejectedValueOnce(new ApiError(422, 'nope'));
    await mount(details());
    await click(buttonIn(section('lock'), 'Lock conversation')!);
    await click([...dialog()!.querySelectorAll<HTMLElement>('[role="radio"]')].find((r) => r.textContent === 'Spam')!);
    await click(buttonIn(dialog()!, 'Lock conversation')!);
    expect(dialog()).toBeNull();
    expect(section('lock').querySelector('[role="alert"]')!.textContent).toContain('GitHub refused the change: nope');
    expect(body('lock')).not.toContain('Locking');
    setLock.mockResolvedValueOnce(details({ lock: { locked: true, reason: 'spam' } }));
    await click(buttonIn(section('lock'), 'Retry')!);
    expect(setLock).toHaveBeenLastCalledWith(7, true, 'spam');
    expect(section('lock').querySelector('[role="alert"]')).toBeNull();
    expect(body('lock')).toBe('Locked as spamUnlock conversation');
  });

  it('raises a danger toast too when the panel is not the one shown', async () => {
    setLock.mockRejectedValue(new ApiError(500, 'boom'));
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(keys.details(7), details());
    qc.setQueryData(keys.reviewers(7), REVIEWERS);
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(DetailsPanel, { sessionId: 7, shown: false })));
    });
    await settle();
    await click(buttonIn(section('lock'), 'Lock conversation')!);
    await click(buttonIn(dialog()!, 'Lock conversation')!);
    expect(useAppStore.getState().toasts.map((t) => `${t.tone}: ${t.text}`)).toEqual(['danger: Failed to update the pull request: boom']);
  });

  it('closes with Cancel and with Escape, and the focus returns to the Lock button', async () => {
    await mount(details());
    const button = buttonIn(section('lock'), 'Lock conversation')!;
    act(() => button.focus());
    await click(button);
    await click(buttonIn(dialog()!, 'Cancel')!);
    expect(dialog()).toBeNull();
    await click(button);
    await key(document.activeElement!, 'Escape');
    expect(dialog()).toBeNull();
    expect(setLock).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);
  });

  it('unlocks at once, with no dialog, and the focus stays on the same button', async () => {
    setLock.mockResolvedValue(details());
    await mount(details({ lock: { locked: true, reason: 'resolved' } }));
    const button = buttonIn(section('lock'), 'Unlock conversation')!;
    act(() => button.focus());
    await click(button);
    expect(dialog()).toBeNull();
    expect(setLock).toHaveBeenCalledWith(7, false, null);
    expect(buttonIn(section('lock'), 'Lock conversation')).toBe(button);
    expect(document.activeElement).toBe(button);
  });

  it('shows a failed unlock as one line in the section', async () => {
    setLock.mockRejectedValue(new ApiError(500, 'boom'));
    await mount(details({ lock: { locked: true, reason: null } }));
    await click(buttonIn(section('lock'), 'Unlock conversation')!);
    expect(section('lock').querySelector('[role="alert"]')!.textContent).toBe('Failed to update the pull request: boom');
  });

  it('closes the dialog when the conversation turns out to be locked already', async () => {
    await mount(details());
    await click(buttonIn(section('lock'), 'Lock conversation')!);
    expect(dialog()).not.toBeNull();
    await act(async () => qc.setQueryData(keys.details(7), details({ lock: { locked: true, reason: null } })));
    await settle();
    expect(dialog()).toBeNull();
  });
});

describe('in Japanese', () => {
  beforeEach(() => useAppStore.setState({ language: 'ja' }));

  it('words the four sections', async () => {
    await mount(
      details({
        development: { repo: 'noi/serpiff', issues: [issue(1)], total_count: 3 },
        subscription: { state: 'ignored', viewer_can_subscribe: true },
        lock: { locked: true, reason: 'too_heated' },
      }),
    );
    expect(body('development')).toContain('ほか2件');
    expect(body('notifications')).toBe('このリポジトリの通知を無視しています。通知を受け取る');
    expect(body('lock')).toBe('ロック中（過熱）会話のロックを解除');
  });

  it('words the empty states, the subscribed text and the unlocked line', async () => {
    await mount(details({ subscription: { state: 'subscribed', viewer_can_subscribe: true } }));
    expect(body('development')).toBe('関連するIssueはありません');
    expect(body('participants')).toContain('参加者はいません');
    expect(body('notifications')).toBe('このプルリクエストの通知を受け取っています。通知を止める');
    expect(body('lock')).toBe('会話をロック');
  });

  it('words the scope line and the lock dialog', async () => {
    setSubscription.mockRejectedValue(apiErrorWithCode(403, 'the GitHub token lacks the notifications scope', 'notifications_scope', 'env'));
    await mount(details());
    await click(buttonIn(section('notifications'), '通知を受け取る')!);
    expect(body('notifications')).toContain('GITHUB_TOKENにnotificationsスコープを足してください。');
    await click(buttonIn(section('lock'), '会話をロック')!);
    const d = container.querySelector('[role="dialog"]')!;
    expect(d.textContent).toContain('このプルリクエストの会話をロック');
    expect(d.textContent).toContain('ほかの人はこのプルリクエストに新しいコメントを書けなくなります。');
    expect([...d.querySelectorAll('[role="radio"]')].map((r) => r.textContent)).toEqual(['理由なし', '話題外', '過熱', '解決済み', 'スパム']);
  });

  it('words Locking… and the Retry of a failed lock', async () => {
    setLock.mockRejectedValueOnce(new ApiError(422, 'x'));
    let resolve!: (d: DetailsInfo) => void;
    await mount(details());
    await click(buttonIn(section('lock'), '会話をロック')!);
    await click(buttonIn(container.querySelector<HTMLElement>('[role="dialog"]')!, '会話をロック')!);
    expect(section('lock').querySelector('[role="alert"]')!.textContent).toBe('GitHubが変更を拒否しました（x）再試行');
    setLock.mockReturnValueOnce(new Promise<DetailsInfo>((r) => (resolve = r)));
    await click(buttonIn(section('lock'), '再試行')!);
    expect(lockLine()).toBe('ロックしています…会話をロック');
    resolve(details());
  });
});
