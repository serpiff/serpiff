// @vitest-environment happy-dom
//
// `SessionPanelInline` (Issue #343, docs/design.md §1 "セッション一覧の並び"):
// folding a repo, the persisted fold state, keyboard navigation skipping a
// folded repo, and the per-repo scroll area past 5 rows. Raw `createRoot`
// like `useCallers.dom.test.ts`; `apiGet` is mocked. happy-dom does no
// layout, so the scroll area's measured height is checked by stubbing
// `offsetTop`/`offsetHeight`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { RepoRecord, SessionRecord } from '../../api/types';
import { COLLAPSED_REPOS_KEY, loadRepoIdSet } from '../../lib/collapsedRepos';
import { useAppStore } from '../../store';
import { Dialog } from '../Dialog/Dialog';
import { SessionPanelInline, SessionSwitcher } from './SessionList';
import styles from './SessionList.module.css';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiDelete = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body: unknown) => Promise<unknown>>();
// `confirmAction` asks in the page's own dialog (docs/design.md §48), which these tests do not mount: it is
// answered by the `window.confirm` stub each test sets.
vi.mock('../../lib/tauri', async (importOriginal) =>
  (await import('../../testing/confirmViaWindow')).confirmViaWindow(await importOriginal<typeof import('../../lib/tauri')>()),
);
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiDelete: (path: string) => apiDelete(path),
  apiPost: (path: string, body: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const STORAGE_KEY = 'serpiff-collapsed-repos';

function aRepo(id: number, name: string): RepoRecord {
  return {
    id,
    develop_position: null,
    path: `/repos/${id}`,
    owner: 'acme',
    name,
    worktree_root: null,
    created_at: '2024-01-01T00:00:00.000Z',
    effective_worktree_root: '/worktrees',
    develop_worktree_dir: '/home/u/serpiff/workspaces/r',
    develop_worktree_dir_display: '~/serpiff/workspaces/r',
    clone_branch: null,
    clone_session_id: null,
    clone_missing: false,
    display_path: `~/repos/${id}`,
    default_base_ref: 'origin/main',
    default_base_ref_source: 'origin_head',
    setup_script: null,
  };
}

// `id` also drives recency: a bigger id is opened later, so listed first.
function aSession(id: number, repoId: number): SessionRecord {
  return {
    id,
    develop_position: null,
    repo_id: repoId,
    kind: { type: 'pull_request', number: id },
    title: `PR ${id}`,
    base_ref: 'origin/main',
    head_sha: 'a'.repeat(40),
    head_unborn: false,
    merge_base_sha: 'b'.repeat(40),
    worktree_path: `/worktrees/${id}`,
    worktree_mode: 'managed',
    develop: false,
    branch_pr: null,
    branch_pr_branch: null,
    develop_owns_branch: false,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
    last_opened_at: `2024-01-01T00:00:${String(id).padStart(2, '0')}.000Z`,
    remote_head: null,
    review_state: null,
    pr_state: null,
    pr_draft: null,
    checks_state: null,
    checks_sha: null,
    conflict_state: null,
    conflict_sha: null,
    head_label: null,
    setup: null,
  };
}

let repos: RepoRecord[];
let sessions: SessionRecord[];
let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let scrollIntoView: MockInstance<Element['scrollIntoView']>;

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({ selectedSessionId: null, selectedSessionAt: 0, collapsedRepos: new Set(), suggestionRunUnseen: {} });
  repos = [aRepo(1, 'alpha'), aRepo(2, 'beta')];
  sessions = [aSession(1, 1), aSession(2, 1), aSession(3, 2)];
  apiGet.mockReset();
  apiDelete.mockReset();
  apiPost.mockReset();
  apiDelete.mockResolvedValue(undefined);
  apiGet.mockImplementation(async (path) => (path === '/api/repos' ? repos : path.startsWith('/api/review-requests') ? { items: [], total: 0 } : sessions));
  scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
  qc = new QueryClient();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// `panels` > 1 renders that many independent panels (they must share the
// fold state, like `SessionSwitcher` and `SessionPanelInline` do).
async function mount(panels = 1, trailing?: ReturnType<typeof createElement>) {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        ...Array.from({ length: panels }, (_, i) => createElement(SessionPanelInline, { key: i, trailing })),
      ),
    );
  });
  // Let the two mocked GETs settle and the list render.
  await vi.waitFor(() => expect(group('alpha')).not.toBeNull());
}

function group(name: string): HTMLElement {
  return container.querySelector(`[role="group"][aria-label="acme/${name}"]`) as HTMLElement;
}
function toggle(name: string): HTMLButtonElement {
  return group(name).querySelector('button[aria-expanded]') as HTMLButtonElement;
}
async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}
function panel(): HTMLElement {
  return container.querySelector('[role="listbox"]') as HTMLElement;
}
async function key(k: string) {
  await act(async () => {
    panel().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
  });
}
function highlighted(): string | null {
  return container.querySelector('[data-highlighted="true"]')?.textContent ?? null;
}

describe('Develop sessions (Issue #1168, docs/design.md §59「Develop と Review のセッションを分ける」)', () => {
  const branch = (id: number, repoId: number): SessionRecord => ({
    ...aSession(id, repoId),
    kind: { type: 'local_branch', name: `b${id}` },
    title: null,
    develop: true,
    worktree_mode: 'develop',
  });
  const optionTexts = () => [...container.querySelectorAll('[role="option"]')].map((o) => o.textContent ?? '');

  it('leaves a Develop branch session out of the list and keeps a Develop PR session, with the D mark', async () => {
    sessions = [aSession(1, 1), branch(2, 1), { ...aSession(3, 1), develop: true }];
    await mount();
    const texts = optionTexts();
    expect(texts.filter((x) => x.includes('PR '))).toHaveLength(2);
    expect(texts.some((x) => x.includes('b2'))).toBe(false);
    expect(container.querySelectorAll(`.${styles.developMark}`)).toHaveLength(1);
  });

  it('counts the hidden Develop sessions in the repo delete confirmation and passes their ids on', async () => {
    sessions = [aSession(1, 1), aSession(2, 1), branch(5, 1)];
    const confirmSpy = vi.fn(() => true);
    vi.stubGlobal('confirm', confirmSpy);
    await mount();
    await click(group('alpha').querySelector('button[aria-label^="Delete repository"]')!);
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('Its 3 sessions'));
  });
});

describe('the Checks mark (Issue #1152)', () => {
  const head = 'a'.repeat(40);
  const rowOf = (id: number) =>
    [...container.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes(`PR ${id}`))!.parentElement!;

  it('sits before the review-state icon, as a labelled img', async () => {
    sessions = [
      { ...aSession(1, 1), checks_state: 'failing', checks_sha: head, review_state: 'approved' },
      { ...aSession(2, 1), checks_state: 'pending', checks_sha: head },
      { ...aSession(3, 2), checks_state: 'success', checks_sha: head },
    ];
    await mount();
    const imgs = [...rowOf(1).querySelectorAll('[role="img"]')];
    expect(imgs.map((i) => i.getAttribute('aria-label'))).toEqual(['Checks failing', 'You approved this pull request']);
    expect(imgs[0].getAttribute('title')).toBe('Checks failing');
    expect(rowOf(2).querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('Checks running');
    expect(rowOf(3).querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('Checks passed');
  });

  it('draws nothing for neutral, closed, another commit, and not read', async () => {
    sessions = [
      { ...aSession(1, 1), checks_state: 'neutral', checks_sha: head },
      { ...aSession(2, 1), checks_state: 'failing', checks_sha: head, pr_state: 'closed' },
      { ...aSession(3, 2), checks_state: 'failing', checks_sha: 'c'.repeat(40) },
    ];
    await mount();
    for (const id of [1, 3]) expect(rowOf(id).querySelector('[aria-label^="Checks"]')).toBeNull();
    expect(rowOf(2).querySelector('[aria-label^="Checks"]')).toBeNull();
    expect(rowOf(1).querySelectorAll('[role="img"]')).toHaveLength(0);
  });
});

describe('the pull request state mark (Issue #1167, docs/design.md §16)', () => {
  const rowOf = (id: number) =>
    [...container.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes(`PR ${id}`))!.parentElement!;
  const mark = (id: number) => [...rowOf(id).querySelectorAll('[role="img"]')].map((i) => i.getAttribute('aria-label'));

  it('marks an open pull request, a draft, a closed and a merged one; an unread state gets none', async () => {
    sessions = [
      { ...aSession(1, 1), pr_state: 'open', pr_draft: false },
      { ...aSession(2, 1), pr_state: 'open', pr_draft: true },
      { ...aSession(3, 2), pr_state: 'closed', pr_draft: false },
      { ...aSession(4, 2), pr_state: 'merged', pr_draft: false },
      { ...aSession(5, 2), pr_state: null, pr_draft: null },
      // Written before the draft flag existed: open.
      { ...aSession(6, 2), pr_state: 'open', pr_draft: null },
    ];
    await mount();
    expect(mark(1)).toEqual(['This pull request is open']);
    expect(mark(2)).toEqual(['This pull request is a draft']);
    expect(mark(3)).toEqual(['This pull request is closed']);
    expect(mark(4)).toEqual(['This pull request is merged']);
    expect(mark(5)).toEqual([]);
    // The slot is drawn even for the unread one (empty), so the marks to its right keep their place.
    expect(rowOf(5).querySelector('[data-pr-state-slot]')).not.toBeNull();
    expect(rowOf(5).querySelector('[data-pr-state-slot]')!.childElementCount).toBe(0);
    expect(rowOf(1).querySelector('[data-pr-state-slot]')!.childElementCount).toBe(1);
    expect(mark(6)).toEqual(['This pull request is open']);
    expect(rowOf(1).querySelector('[role="img"]')?.getAttribute('title')).toBe('This pull request is open');
  });

  it('puts the mark before the Checks mark and the review state, in a slot like the review state\'s', async () => {
    sessions = [{ ...aSession(1, 1), pr_state: 'open', pr_draft: true, checks_state: 'failing', checks_sha: 'a'.repeat(40), review_state: 'approved' }];
    await mount();
    expect(mark(1)).toEqual(['This pull request is a draft', 'Checks failing', 'You approved this pull request']);
    // Its own slot, the review state's (an 18px box), so the row's widths do not move.
    const [pr, , review] = [...rowOf(1).querySelectorAll('[role="img"]')];
    expect(pr!.parentElement!.className).toBe(review!.parentElement!.className);
  });
});

describe('folding a repo', () => {
  it('starts open, folds on the name click and unfolds again', async () => {
    await mount();
    expect(toggle('alpha').getAttribute('aria-expanded')).toBe('true');
    expect(group('alpha').querySelectorAll('[role="option"]')).toHaveLength(2);

    await click(toggle('alpha'));
    expect(toggle('alpha').getAttribute('aria-expanded')).toBe('false');
    expect(group('alpha').querySelectorAll('[role="option"]')).toHaveLength(0);
    // The other repo is untouched.
    expect(group('beta').querySelectorAll('[role="option"]')).toHaveLength(1);

    await click(toggle('alpha'));
    expect(toggle('alpha').getAttribute('aria-expanded')).toBe('true');
    expect(group('alpha').querySelectorAll('[role="option"]')).toHaveLength(2);
  });

  it('shows the session count only while folded', async () => {
    await mount();
    expect(group('alpha').textContent).not.toContain('(2)');
    await click(toggle('alpha'));
    expect(group('alpha').textContent).toContain('(2)');
  });

  it('hides "No sessions" of a folded empty repo, and shows (0)', async () => {
    sessions = [aSession(1, 1)];
    await mount();
    expect(group('beta').textContent).toContain('No sessions');
    await click(toggle('beta'));
    expect(group('beta').textContent).not.toContain('No sessions');
    expect(group('beta').textContent).toContain('(0)');
  });

  it('does not fold when the + button is clicked', async () => {
    await mount();
    await click(group('alpha').querySelector('button[aria-label^="New session in"]')!);
    // The new-session form replaces the list.
    expect(container.querySelector('[role="group"]')).toBeNull();
    const cancel = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!;
    await click(cancel);
    expect(toggle('alpha').getAttribute('aria-expanded')).toBe('true');
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('opens that repo\'s settings from the gear between + and ✕, without folding (Issue #416)', async () => {
    repos = [{ ...aRepo(1, 'alpha'), setup_script: 'make setup' }, aRepo(2, 'beta')];
    await mount();
    const buttons = [...group('alpha').querySelectorAll('button[aria-label]')].map((b) => b.getAttribute('aria-label'));
    const gear = buttons.indexOf('Repository settings');
    expect(buttons[gear - 1]).toMatch(/^New session in/);
    expect(buttons[gear + 1]).toMatch(/^Delete repository/);

    await click(group('alpha').querySelector('button[aria-label="Repository settings"]')!);
    expect(container.querySelector('[role="dialog"] h2')!.textContent).toBe('Repository settings — acme/alpha');
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('make setup');
    expect(toggle('alpha').getAttribute('aria-expanded')).toBe('true');

    await click([...container.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('points aria-controls at the sessions container only while unfolded', async () => {
    await mount();
    const id = toggle('alpha').getAttribute('aria-controls')!;
    expect(container.querySelector(`[id="${id}"]`)).not.toBeNull();
    await click(toggle('alpha'));
    expect(toggle('alpha').hasAttribute('aria-controls')).toBe(false);
  });

  it('does not let a mouse press focus the toggle', async () => {
    await mount();
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    await act(async () => {
      toggle('alpha').dispatchEvent(down);
    });
    expect(down.defaultPrevented).toBe(true);
  });

  it('shares the fold state between panels', async () => {
    await mount(2);
    const toggles = () => [...container.querySelectorAll('[aria-label="acme/alpha"] button[aria-expanded]')];
    await click(toggles()[0]);
    expect(toggles().map((t) => t.getAttribute('aria-expanded'))).toEqual(['false', 'false']);
  });

  it('persists the folded repo ids and restores them on the next mount', async () => {
    await mount();
    await click(toggle('alpha'));
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual([1]);

    act(() => root.unmount());
    // A fresh page load: the store is seeded from localStorage again.
    useAppStore.setState({ collapsedRepos: loadRepoIdSet(COLLAPSED_REPOS_KEY) });
    root = createRoot(container);
    await mount();
    expect(toggle('alpha').getAttribute('aria-expanded')).toBe('false');
    expect(toggle('beta').getAttribute('aria-expanded')).toBe('true');
  });

  it('stays folded when the selected session lives in the folded repo', async () => {
    useAppStore.setState({ selectedSessionId: 2 });
    useAppStore.setState({ collapsedRepos: new Set([1]) });
    await mount();
    expect(toggle('alpha').getAttribute('aria-expanded')).toBe('false');
    // Selected session is not navigable, so the highlight starts on "New session".
    expect(highlighted()).toContain('New session');
  });
});

describe('keyboard navigation', () => {
  it('skips the sessions of a folded repo', async () => {
    useAppStore.setState({ collapsedRepos: new Set([1]) });
    await mount();
    // Order: beta (session 3 newest) then alpha (folded).
    await key('ArrowDown');
    expect(highlighted()).toContain('#3');
    await key('ArrowDown');
    expect(highlighted()).toContain('#3'); // already last reachable row
  });

  it('keeps the highlight on the same session across a fold, else falls back to New session', async () => {
    await mount();
    await key('ArrowDown'); // beta #3? alpha newest is #2, beta is #3 -> beta first
    expect(highlighted()).toContain('#3');
    await click(toggle('alpha')); // fold the other repo: highlight stays on #3
    expect(highlighted()).toContain('#3');
    await click(toggle('beta')); // fold the highlighted one: back to New session
    expect(highlighted()).toContain('New session');
  });

  it('selects the next visible session with Enter after a fold', async () => {
    await mount();
    await click(toggle('beta'));
    await key('ArrowDown');
    await key('Enter');
    expect(useAppStore.getState().selectedSessionId).toBe(2); // alpha's newest
  });

  it('falls back to the New session row when the highlighted repo is folded, and Enter opens the form', async () => {
    await mount();
    await key('ArrowDown'); // #3 in beta
    await click(toggle('beta'));
    expect(highlighted()).toContain('New session');
    await key('Enter');
    expect(container.querySelector('[role="group"]')).toBeNull();
  });

  it('scrolls the highlighted row into view on ArrowDown/ArrowUp only', async () => {
    await mount();
    await key('ArrowDown');
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
    const target = scrollIntoView.mock.contexts[0] as Element;
    expect(target.getAttribute('data-highlighted')).toBe('true');
    expect(target.textContent).toContain('#3');
    scrollIntoView.mockClear();
    await key('ArrowUp');
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect((scrollIntoView.mock.contexts[0] as Element).textContent).toContain('New session');
    scrollIntoView.mockClear();
    await key('ArrowUp'); // already at the top: no move, no scroll
    expect(scrollIntoView).not.toHaveBeenCalled();
    await click(toggle('alpha')); // mouse never scrolls
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});

describe('per-repo scroll area', () => {
  function manySessions(n: number) {
    sessions = Array.from({ length: n }, (_, i) => aSession(i + 1, 1));
  }
  function scrollArea() {
    return group('alpha').querySelector(`.${styles.repoSessionsScroll}`) as HTMLElement | null;
  }

  it('does not limit a repo with 5 sessions or fewer', async () => {
    manySessions(5);
    await mount();
    expect(scrollArea()).toBeNull();
  });

  it('wraps a repo with more than 5 sessions in a scroll area', async () => {
    manySessions(6);
    await mount();
    expect(scrollArea()).not.toBeNull();
    expect(scrollArea()!.children).toHaveLength(6);
  });

  // happy-dom does no layout: rows are 30px tall, stacked from the container's top.
  function stubLayout() {
    return vi
      .spyOn(Element.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: Element) {
        const parent = this.parentElement;
        const i = parent && parent.id.includes('-repo-') ? [...parent.children].indexOf(this) : -1;
        const top = i < 0 ? 0 : i * 30;
        const height = i < 0 ? 300 : 30;
        return { top, bottom: top + height, height } as DOMRect;
      });
  }

  it('limits the height to the measured bottom of the 5th row', async () => {
    manySessions(6);
    stubLayout();
    await mount();
    expect(scrollArea()!.style.maxHeight).toBe('150px');
  });

  it('measures again after a fold and unfold', async () => {
    manySessions(6);
    stubLayout();
    await mount();
    await click(toggle('alpha'));
    expect(scrollArea()).toBeNull();
    await click(toggle('alpha'));
    expect(scrollArea()!.style.maxHeight).toBe('150px');
  });

  it('keeps the same container and rows when the count crosses 5', async () => {
    manySessions(5);
    await mount();
    const row = group('alpha').querySelector('[data-highlighted]')!;
    const box = row.parentElement!;
    await act(async () => {
      qc.setQueryData(keys.sessions(), [...sessions, aSession(6, 1)]);
    });
    await vi.waitFor(() => expect(box.classList.contains(styles.repoSessionsScroll)).toBe(true));
    expect(row.isConnected).toBe(true);
    expect(row.parentElement).toBe(box);
    expect(group('alpha').querySelectorAll('[role="option"]')).toHaveLength(6);
  });
});

describe('Suggestions run marks (Issue #380)', () => {
  const run = (status: 'running' | 'done' | 'failed' | 'canceled') => ({ id: 1, status, comments: 2 });
  function rowOf(id: number): HTMLElement {
    const label = [...container.querySelectorAll('[role="option"]')].find((o) => o.textContent?.includes(`#${id} `))!;
    return label.parentElement as HTMLElement;
  }

  it('marks running with a spinner, and unseen done/failed runs with the sparkle', async () => {
    sessions = [
      { ...aSession(1, 1), suggestion_run: run('running') },
      { ...aSession(2, 1), suggestion_run: run('done') },
      { ...aSession(3, 2), suggestion_run: run('failed') },
      { ...aSession(4, 2), suggestion_run: run('done') },
    ];
    useAppStore.setState({
      suggestionRunUnseen: {
        2: { runId: 1, status: 'done', comments: 2 },
        3: { runId: 1, status: 'failed', comments: 0 },
      },
    });
    await mount();
    expect(rowOf(1).querySelector('[aria-label="Suggestions running"]')).not.toBeNull();
    expect(rowOf(2).querySelector('[aria-label="Suggestions finished: 2 suggestions"]')).not.toBeNull();
    expect(rowOf(3).querySelector('[aria-label="Suggestions finished: Failed"]')).not.toBeNull();
    // A finished run that is not unseen shows nothing.
    expect(rowOf(4).querySelector('[role="img"]')).toBeNull();
  });

  it('words the run marks in Japanese (Issue #855)', async () => {
    sessions = [
      { ...aSession(1, 1), suggestion_run: run('running') },
      { ...aSession(2, 1), suggestion_run: run('done') },
    ];
    useAppStore.setState({ language: 'ja', suggestionRunUnseen: { 2: { runId: 1, status: 'done', comments: 2 } } });
    try {
      await mount();
      expect(rowOf(1).querySelector('[aria-label="Suggestionsを実行中"]')).not.toBeNull();
      expect(rowOf(2).querySelector('[aria-label^="Suggestionsが完了しました："]')).not.toBeNull();
    } finally {
      useAppStore.setState({ language: 'en' });
    }
  });

  it('puts no run mark on the header trigger, whichever session is running', async () => {
    sessions = [
      { ...aSession(1, 1), suggestion_run: run('running') },
      { ...aSession(2, 1), suggestion_run: run('running') },
    ];
    useAppStore.setState({ selectedSessionId: 1 });
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SessionSwitcher)));
    });
    await vi.waitFor(() => expect(container.querySelector('button[aria-haspopup="listbox"]')).not.toBeNull());
    const trigger = container.querySelector('button[aria-haspopup="listbox"]')!;
    expect(trigger.querySelector('[aria-hidden="true"]:not(svg)')).toBeNull();
    expect(trigger.textContent).not.toContain('running');
  });
});

describe('header repo label of same-name repositories', () => {
  it('adds the path tail to the label and the tooltip, and the full path as the label title', async () => {
    repos = [
      { ...aRepo(1, 'alpha'), display_path: '~/dev/repo/alpha' },
      { ...aRepo(2, 'alpha'), display_path: '~/dev/work/alpha' },
    ];
    sessions = [aSession(1, 1)];
    useAppStore.setState({ selectedSessionId: 1 });
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SessionSwitcher)));
    });
    await vi.waitFor(() => expect(container.querySelector('[data-header-text-watch]')).not.toBeNull());
    await vi.waitFor(() => expect(container.textContent).toContain('acme/alpha \u00B7 repo/alpha'));
    const label = container.querySelector('span[data-header-text-watch]') as HTMLElement;
    expect(label.title).toBe('~/dev/repo/alpha');
    const trigger = container.querySelector('button[aria-haspopup="listbox"]') as HTMLElement;
    expect(trigger.title).toContain('acme/alpha \u00B7 repo/alpha');
  });
});

describe('deleting a repo (Issue #401)', () => {
  const del = (name: string) =>
    group(name).querySelector('button[aria-label^="Delete repository"]') as HTMLButtonElement;

  it('confirms with the repo and its session count, then DELETEs it', async () => {
    const confirmSpy = vi.fn(() => true);
    vi.stubGlobal('confirm', confirmSpy);
    await mount();
    await click(del('alpha'));
    expect(confirmSpy).toHaveBeenCalledWith(
      'Delete repository acme/alpha?\n\nIts 2 sessions and their managed worktrees will be removed.\nThe local clone at /repos/1 is not touched.',
    );
    await vi.waitFor(() => expect(apiDelete).toHaveBeenCalledWith('/api/repos/1'));
  });

  it('does nothing when the confirm is declined', async () => {
    vi.stubGlobal('confirm', vi.fn(() => false));
    await mount();
    await click(del('alpha'));
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it('does not fold the repo, whether or not the confirm is accepted', async () => {
    // Pending forever for the accepted round: once the DELETE resolves,
    // `onRepoDeleted` unfolds the repo anyway, which would hide a click that
    // leaked into the toggle.
    apiDelete.mockReturnValue(new Promise<void>(() => {}));
    await mount();
    for (const answer of [false, true]) {
      vi.stubGlobal('confirm', vi.fn(() => answer));
      await click(del('alpha'));
      expect(toggle('alpha').getAttribute('aria-expanded')).toBe('true');
    }
  });

  it('takes the `✕` away only from the deleting repo while the DELETE is pending, and brings it back after', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    let resolve!: () => void;
    apiDelete.mockReturnValue(new Promise<void>((r) => (resolve = () => r())));
    await mount();
    await click(del('alpha'));
    await vi.waitFor(() => expect(del('alpha')).toBeNull());
    expect(del('beta')).not.toBeNull();
    await act(async () => resolve());
    await vi.waitFor(() => expect(del('alpha')).not.toBeNull());
  });

  it('writes the deleted repo\'s folded state back to localStorage', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    await mount();
    await click(toggle('alpha'));
    await click(toggle('beta'));
    expect([...loadRepoIdSet(COLLAPSED_REPOS_KEY)].sort()).toEqual([1, 2]);
    await click(del('alpha'));
    await vi.waitFor(() => expect([...loadRepoIdSet(COLLAPSED_REPOS_KEY)]).toEqual([2]));
  });

  it('keeps A deleting when B\'s DELETE finishes while A is still pending', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    let resolveB!: () => void;
    apiDelete.mockImplementation((path) =>
      path === '/api/repos/2' ? new Promise<void>((r) => (resolveB = () => r())) : new Promise<void>(() => {}),
    );
    await mount();
    await click(del('alpha'));
    await vi.waitFor(() => expect(del('alpha')).toBeNull());
    await click(del('beta'));
    await vi.waitFor(() => expect(del('beta')).toBeNull());

    await act(async () => resolveB());
    // The mocked list still has beta, so its `✕` comes back.
    await vi.waitFor(() => expect(del('beta')).not.toBeNull());
    expect(del('alpha')).toBeNull();
  });

  it('shows the deleting state in every panel showing the repo', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    apiDelete.mockReturnValue(new Promise<void>(() => {}));
    await mount(2);
    const alphaGroups = () => [...container.querySelectorAll('[role="group"][aria-label="acme/alpha"]')];
    expect(alphaGroups()).toHaveLength(2);
    await click(alphaGroups()[0].querySelector('button[aria-label^="Delete repository"]')!);
    await vi.waitFor(() => expect(alphaGroups().map((g) => g.getAttribute('aria-busy'))).toEqual(['true', 'true']));
    expect(alphaGroups().every((g) => g.textContent!.includes('Deleting…'))).toBe(true);
  });
});

describe('a repo being deleted (docs/design.md §1「削除中の表示」)', () => {
  const del = (name: string) =>
    group(name).querySelector('button[aria-label^="Delete repository"]') as HTMLButtonElement | null;
  const rowButtons = (name: string) => [...group(name).querySelectorAll('[role="option"]')] as HTMLButtonElement[];

  async function startDeleting(name: string) {
    vi.stubGlobal('confirm', vi.fn(() => true));
    apiDelete.mockReturnValue(new Promise<void>(() => {}));
    await click(del(name)!);
    await vi.waitFor(() => expect(group(name).getAttribute('aria-busy')).toBe('true'));
  }

  it('shows the spinner and the wording instead of `+`, the gear and `✕`', async () => {
    await mount();
    expect(group('alpha').getAttribute('aria-busy')).toBeNull();
    await startDeleting('alpha');
    const heading = group('alpha').firstElementChild as HTMLElement;
    expect(heading.textContent).toContain('Deleting…');
    expect(heading.querySelector('[class*="spin"]')).not.toBeNull();
    expect(heading.querySelector('button[aria-label^="New session in"]')).toBeNull();
    expect(heading.querySelector('button[aria-label="Repository settings"]')).toBeNull();
    expect(del('alpha')).toBeNull();
    // The other repo is untouched.
    expect(group('beta').getAttribute('aria-busy')).toBeNull();
    expect(group('beta').textContent).not.toContain('Deleting…');
    expect(group('beta').querySelector('button[aria-label^="New session in"]')).not.toBeNull();
    expect(del('beta')).not.toBeNull();
  });

  it('dims the rows, disables them and hides their `✕` (kept, so the layout does not shift), keeping the PR link', async () => {
    await mount();
    await startDeleting('alpha');
    expect(rowButtons('alpha')).toHaveLength(2);
    expect(rowButtons('alpha').every((b) => b.disabled)).toBe(true);
    const crosses = [...group('alpha').querySelectorAll(`.${styles.deleteButton}`)] as HTMLButtonElement[];
    expect(crosses).toHaveLength(2);
    expect(crosses.every((b) => b.disabled)).toBe(true);
    expect(group('alpha').querySelectorAll(`.${styles.sessionRowWrapDeleting}`)).toHaveLength(2);
    expect(group('alpha').querySelectorAll(`.${styles.rowPrLink}`)).toHaveLength(2);
    // beta's row is a normal one.
    expect(rowButtons('beta')[0].disabled).toBe(false);
    expect((group('beta').querySelector(`.${styles.deleteButton}`) as HTMLButtonElement).disabled).toBe(false);
    expect(group('beta').querySelector(`.${styles.sessionRowWrapDeleting}`)).toBeNull();
  });

  it('does not delete a session from its disabled `✕`', async () => {
    await mount();
    await startDeleting('alpha');
    apiDelete.mockClear();
    const confirmSpy = vi.fn(() => true);
    vi.stubGlobal('confirm', confirmSpy);
    await click(group('alpha').querySelector(`.${styles.deleteButton}`)!);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it('does not open a deleting row on click', async () => {
    await mount();
    await startDeleting('alpha');
    await click(rowButtons('alpha')[0]);
    expect(useAppStore.getState().selectedSessionId).toBeNull();
  });

  it('keeps the disabled `Clone missing` mark', async () => {
    repos[0].clone_missing = true;
    await mount();
    await startDeleting('alpha');
    const mark = group('alpha').querySelector(`.${styles.cloneMissing}`) as HTMLButtonElement;
    expect(mark.disabled).toBe(true);
  });

  it('skips the rows with the arrow keys', async () => {
    await mount();
    await startDeleting('beta');
    // beta (#3) is deleting, so only alpha's #2 and #1 are reachable.
    await key('ArrowDown');
    expect(highlighted()).toContain('#2');
    await key('ArrowDown');
    expect(highlighted()).toContain('#1');
    await key('ArrowDown');
    expect(highlighted()).toContain('#1');
  });

  it('puts the highlight back on New session when the highlighted session\'s repo starts deleting', async () => {
    await mount();
    await key('ArrowDown');
    expect(highlighted()).toContain('#3');
    await startDeleting('beta');
    expect(highlighted()).toContain('New session');
  });

  it('keeps the highlight on its session when another repo starts deleting', async () => {
    await mount();
    await key('ArrowDown');
    await key('ArrowDown');
    expect(highlighted()).toContain('#2');
    await startDeleting('beta');
    expect(highlighted()).toContain('#2');
    await key('Enter');
    expect(useAppStore.getState().selectedSessionId).toBe(2);
  });

  it('follows a deletion started from the other panel', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    apiDelete.mockReturnValue(new Promise<void>(() => {}));
    await mount(2);
    // Highlight beta's #3 in the first panel only (keys go to the first listbox).
    await key('ArrowDown');
    expect(container.querySelectorAll('[data-highlighted="true"]')[0].textContent).toContain('#3');
    const betaInSecond = container.querySelectorAll('[role="group"][aria-label="acme/beta"]')[1];
    await click(betaInSecond.querySelector('button[aria-label^="Delete repository"]')!);
    await vi.waitFor(() => expect(group('beta').getAttribute('aria-busy')).toBe('true'));
    expect(container.querySelector('[data-highlighted="true"]')!.textContent).toContain('New session');
  });

  it('stays deleting until the lists are re-read, and the highlight survives the re-read', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    let resolve!: () => void;
    apiDelete.mockReturnValue(new Promise<void>((r) => (resolve = () => r())));
    await mount();
    await key('ArrowDown');
    await key('ArrowDown');
    expect(highlighted()).toContain('#2'); // alpha, after beta's #3
    await click(del('beta')!);
    await vi.waitFor(() => expect(group('beta').getAttribute('aria-busy')).toBe('true'));
    expect(highlighted()).toContain('#2');
    // The DELETE succeeds, but the re-read of the lists is held back.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    apiGet.mockImplementation(async (path) => {
      await gate;
      return path === '/api/repos' ? repos : sessions;
    });
    repos = repos.filter((r) => r.id !== 2);
    sessions = sessions.filter((s) => s.repo_id !== 2);
    await act(async () => resolve());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(group('beta').getAttribute('aria-busy')).toBe('true');
    expect(rowButtons('beta').every((b) => b.disabled)).toBe(true);
    await act(async () => release());
    await vi.waitFor(() => expect(group('beta')).toBeNull());
    expect(highlighted()).toContain('#2');
  });

  it('keeps the highlight on its session when the repo before it fails to delete and comes back', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    let reject!: (e: Error) => void;
    apiDelete.mockReturnValue(new Promise<void>((_, r) => (reject = r)));
    await mount();
    await key('ArrowDown');
    await key('ArrowDown');
    expect(highlighted()).toContain('#2');
    await click(del('beta')!);
    await vi.waitFor(() => expect(group('beta').getAttribute('aria-busy')).toBe('true'));
    expect(highlighted()).toContain('#2');
    await act(async () => reject(new Error('boom')));
    await vi.waitFor(() => expect(group('beta').getAttribute('aria-busy')).toBeNull());
    expect(rowButtons('beta')[0].disabled).toBe(false);
    expect(highlighted()).toContain('#2');
  });

  it('still folds and unfolds', async () => {
    await mount();
    await startDeleting('alpha');
    await click(toggle('alpha'));
    expect(toggle('alpha').getAttribute('aria-expanded')).toBe('false');
    expect(group('alpha').querySelectorAll('[role="option"]')).toHaveLength(0);
    expect(group('alpha').textContent).toContain('Deleting…');
    await click(toggle('alpha'));
    expect(rowButtons('alpha')).toHaveLength(2);
  });

  it('does not close the open session', async () => {
    useAppStore.setState({ selectedSessionId: 1 });
    await mount();
    await startDeleting('alpha');
    expect(useAppStore.getState().selectedSessionId).toBe(1);
  });
});

describe('deleting a session', () => {
  const sessionDelete = () =>
    group('alpha').querySelector('button[class*="deleteButton"]') as HTMLButtonElement;

  it('does nothing when the confirm is declined', async () => {
    vi.stubGlobal('confirm', vi.fn(() => false));
    await mount();
    await click(sessionDelete());
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it('DELETEs the session once confirmed', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    await mount();
    await click(sessionDelete());
    await vi.waitFor(() => expect(apiDelete).toHaveBeenCalledWith('/api/sessions/2'));
  });
});

describe('a selection missing from the list (Issue #191)', () => {
  it('is kept while the list is refetching, and dropped once the fetched list lacks it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await mount();
    let release: (v: SessionRecord[]) => void = () => {};
    apiGet.mockImplementation((path) =>
      path === '/api/repos' ? Promise.resolve(repos) : new Promise<SessionRecord[]>((r) => (release = r)),
    );
    // A selection restored from storage (time 0, so only the refetch keeps it)
    // is invalidated away in the same act: kept by the `isFetching` condition alone.
    await act(async () => {
      useAppStore.setState({ selectedSessionId: 99, selectedSessionAt: 0 });
      void qc.invalidateQueries({ queryKey: keys.sessions() });
    });
    expect(qc.isFetching({ queryKey: keys.sessions() })).toBe(1);
    expect(useAppStore.getState().selectedSessionId).toBe(99);

    await act(async () => release(sessions));
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBeNull());
  });
});

describe('a selection the list has not caught up with (Issue #486, §7)', () => {
  // `dataUpdatedAt` and `selectedSessionAt` are both `Date.now()`; step the
  // clock so "a newer list" is strictly newer.
  async function tick() {
    await act(async () => {
      vi.setSystemTime(Date.now() + 1000);
    });
  }
  async function refetch() {
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.sessions() });
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  it('is kept after the list was fetched, dropped by a newer list that lacks it, kept by one that has it', async () => {
    await mount();
    await tick();
    await act(async () => {
      useAppStore.getState().setSelectedSessionId(99);
    });
    expect(useAppStore.getState().selectedSessionId).toBe(99);

    // A newer list that contains it keeps it.
    sessions = [...sessions, aSession(99, 1)];
    await tick();
    await refetch();
    expect(useAppStore.getState().selectedSessionId).toBe(99);

    // A newer list without it drops it.
    sessions = sessions.filter((s) => s.id !== 99);
    await tick();
    await refetch();
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBeNull());
  });

  it('drops a persisted selection (no recorded time) missing from the first list', async () => {
    useAppStore.setState({ selectedSessionId: 99 });
    await mount();
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBeNull());
  });
});

describe('the trailing element of the "+ New session" row (Issue #497, §34)', () => {
  it('sits beside the button, outside the options, and leaves the keyboard order alone', async () => {
    await mount(1, createElement('span', { 'data-testid': 'trailing' }, 'chip'));
    const trailing = container.querySelector('[data-testid="trailing"]')!;
    const newRow = container.querySelector('[role="option"]') as HTMLElement;
    expect(newRow.textContent).toContain('New session');
    expect(newRow.contains(trailing)).toBe(false);
    expect(newRow.parentElement).toBe(trailing.parentElement!.parentElement);
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(4); // + New session and 3 sessions
    expect(highlighted()).toContain('New session');
    await key('ArrowDown');
    expect(highlighted()).not.toContain('New session');
  });

  it('is absent without it', async () => {
    await mount();
    expect(container.querySelector('[data-testid="trailing"]')).toBeNull();
  });
});

describe('the Clone missing mark and the locate dialog (Issue #356)', () => {
  const mark = () => container.querySelector(`.${styles.cloneMissing}`) as HTMLButtonElement | null;
  const dialog = () => document.body.querySelector('[role="dialog"]') as HTMLElement | null;
  const button = (text: string) =>
    [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement;
  async function typePath(value: string) {
    const input = dialog()!.querySelector('input') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  const repoGets = () => apiGet.mock.calls.filter(([p]) => p === '/api/repos').length;

  it('shows only on a repo whose clone is missing, with the old path in its title', async () => {
    repos[0].clone_missing = true;
    await mount();
    expect(group('alpha').querySelectorAll(`.${styles.cloneMissing}`)).toHaveLength(1);
    expect(group('beta').querySelector(`.${styles.cloneMissing}`)).toBeNull();
    expect(mark()!.textContent).toBe('Clone missing');
    expect(mark()!.title).toBe('~/repos/1');
    expect(mark()!.tabIndex).toBe(-1);
  });

  it('is absent when no clone is missing', async () => {
    await mount();
    expect(mark()).toBeNull();
  });

  it('opens the dialog on click without folding the repo', async () => {
    repos[0].clone_missing = true;
    await mount();
    await click(mark()!);
    expect(dialog()!.textContent).toContain('Locate the clone of acme/alpha');
    expect(dialog()!.textContent).toContain('It was at ~/repos/1');
    expect(toggle('alpha').getAttribute('aria-expanded')).toBe('true');
  });

  it('POSTs the path, then closes and refetches repos and sessions on success', async () => {
    repos[0].clone_missing = true;
    apiPost.mockImplementation(async () => {
      repos = [{ ...repos[0], clone_missing: false, path: '/new/alpha' }, repos[1]];
      return repos[0];
    });
    await mount();
    const before = repoGets();
    await click(mark()!);
    await typePath('/new/alpha');
    await act(async () => {
      button('Locate').click();
    });
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(apiPost).toHaveBeenCalledWith('/api/repos/1/relocate', { path: '/new/alpha' });
    await vi.waitFor(() => expect(repoGets()).toBeGreaterThan(before));
    await vi.waitFor(() => expect(mark()).toBeNull());
  });

  it('keeps the dialog open with the server message on failure', async () => {
    repos[0].clone_missing = true;
    apiPost.mockRejectedValue(new Error('the clone at /x is acme/other, not acme/alpha'));
    await mount();
    await click(mark()!);
    await typePath('/x');
    await act(async () => {
      button('Locate').click();
    });
    await vi.waitFor(() => expect(dialog()!.textContent).toContain('the clone at /x is acme/other, not acme/alpha'));
    expect(button('Locate').disabled).toBe(false);
  });

  it('explains a path that is already another repository (existing_repo_id)', async () => {
    repos[0].clone_missing = true;
    apiPost.mockRejectedValue(new ApiError(409, 'repository already registered', undefined, 2));
    await mount();
    await click(mark()!);
    await typePath('/repos/2');
    await act(async () => {
      button('Locate').click();
    });
    await vi.waitFor(() =>
      expect(dialog()!.textContent).toContain(
        'This path is already registered as acme/beta (~/repos/2). Delete that repository from the list, then locate again.',
      ),
    );
  });

  it('falls back to the server message when that repository is not in the cache', async () => {
    repos[0].clone_missing = true;
    apiPost.mockRejectedValue(new ApiError(409, 'repository already registered', undefined, 99));
    await mount();
    await click(mark()!);
    await typePath('/repos/99');
    await act(async () => {
      button('Locate').click();
    });
    await vi.waitFor(() => expect(dialog()!.textContent).toContain('repository already registered'));
  });

  it('disables Locate while the request is in flight', async () => {
    repos[0].clone_missing = true;
    apiPost.mockReturnValue(new Promise(() => {}));
    await mount();
    await click(mark()!);
    await typePath('/x');
    await act(async () => {
      button('Locate').click();
    });
    await vi.waitFor(() => expect(button('Locate').disabled).toBe(true));
  });

  it('does not close on Escape or a backdrop click while the request is in flight', async () => {
    repos[0].clone_missing = true;
    apiPost.mockReturnValue(new Promise(() => {}));
    await mount();
    await click(mark()!);
    await typePath('/x');
    await act(async () => {
      button('Locate').click();
    });
    await vi.waitFor(() => expect(button('Locate').disabled).toBe(true));
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(dialog()).not.toBeNull();
    const backdrop = dialog()!.parentElement!;
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(dialog()).not.toBeNull();
  });

  it('disables the mark while the repo is being deleted', async () => {
    repos[0].clone_missing = true;
    vi.stubGlobal('confirm', vi.fn(() => true));
    apiDelete.mockReturnValue(new Promise(() => {}));
    await mount();
    await click(group('alpha').querySelector(`.${styles.repoDeleteButton}`)!);
    await vi.waitFor(() => expect(group('alpha').getAttribute('aria-busy')).toBe('true'));
    expect(mark()!.disabled).toBe(true);
  });

  it('closes on Cancel and on Escape without posting', async () => {
    repos[0].clone_missing = true;
    await mount();
    await click(mark()!);
    await act(async () => {
      button('Cancel').click();
    });
    expect(dialog()).toBeNull();
    await click(mark()!);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(dialog()).toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
  });
});

describe('same-name repositories (docs/design.md §1「同名のリポジトリの見分け」)', () => {
  it('adds the path tail to both headings, and the full path as title', async () => {
    repos = [
      aRepo(1, 'alpha'),
      { ...aRepo(2, 'beta'), display_path: '~/dev/repo/beta' },
      { ...aRepo(3, 'BETA'), display_path: '~/dev/work/beta' },
    ];
    await mount();
    const headings = [...container.querySelectorAll('[role="group"]')].map((g) => g.getAttribute('aria-label'));
    expect(headings.sort()).toEqual(['acme/BETA \u00B7 work/beta', 'acme/alpha', 'acme/beta \u00B7 repo/beta']);
    expect(container.querySelector('button[aria-label="Delete repository acme/beta \u00B7 repo/beta"]')).not.toBeNull();
    expect(container.querySelector('[title="~/dev/work/beta"]')).not.toBeNull();
  });
});

describe('the switcher panel and a dialog above it (Issue #978, §48)', () => {
  const trigger = () => container.querySelector('button[aria-haspopup="listbox"]') as HTMLElement;
  const press = async (el: Element) => {
    await act(async () => {
      el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  };
  async function openPanel() {
    useAppStore.setState({ selectedSessionId: 1 });
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SessionSwitcher)));
    });
    await vi.waitFor(() => expect(trigger()).not.toBeNull());
    await click(trigger());
    expect(panel()).not.toBeNull();
  }
  // Like the serp errors: a shared Dialog drawn outside the header, in its own root.
  let dialogHost: HTMLDivElement;
  let dialogRoot: Root;
  let closed: number;
  beforeEach(() => {
    closed = 0;
    dialogHost = document.createElement('div');
    document.body.appendChild(dialogHost);
    dialogRoot = createRoot(dialogHost);
  });
  afterEach(() => {
    act(() => dialogRoot.unmount());
    dialogHost.remove();
  });
  const showDialog = () =>
    act(() => {
      dialogRoot.render(
        createElement(Dialog, { title: 'Above', onClose: () => void closed++ }, createElement('button', { id: 'dlg-close' }, 'Close')),
      );
    });

  it('stays open when the dialog above takes a press on its Close or its backdrop', async () => {
    await openPanel();
    await showDialog();
    await press(document.getElementById('dlg-close')!);
    expect(panel()).not.toBeNull();
    await press(document.querySelector('[data-modal-layer]')!);
    expect(panel()).not.toBeNull();
    expect(closed).toBe(1); // the dialog's own backdrop click still closes the dialog
  });

  it('still closes on a press outside when no dialog is above', async () => {
    await openPanel();
    await press(document.body);
    expect(panel()).toBeNull();
  });

  it('closes on a press outside once the dialog is gone', async () => {
    await openPanel();
    await showDialog();
    await act(async () => dialogRoot.render(null));
    await press(document.body);
    expect(panel()).toBeNull();
  });
});

// docs/design.md §91 (Issue #1454): over remote access, repository management and session deleting are not offered, even on a wide
// window. The five entries: Clone missing, the repo's +, gear and delete, and the session's delete. The Mac's wide window keeps
// all five (the it right below the remote one); the narrow screen (§92) hides them too.
describe('management entries over remote access (Issue #1454)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useAppStore.setState({ windowWidth: 1024 });
  });

  async function mountWith(width: number, remote: boolean) {
    if (remote) vi.stubGlobal('location', { ...window.location, hostname: 'my-mac.tail1234.ts.net' });
    useAppStore.setState({ windowWidth: width });
    repos[0].clone_missing = true;
    // The entry rows (§93) ask for the review requests as well.
    apiGet.mockImplementation(async (path) =>
      path === '/api/repos' ? repos : path.startsWith('/api/review-requests') ? { items: [], total: 0 } : sessions,
    );
    await mount();
  }
  const entries = () => {
    const g = group('alpha');
    return [
      g.querySelector(`.${styles.cloneMissing}`),
      g.querySelector(`.${styles.repoAddButton}`),
      g.querySelector(`.${styles.repoSettingsButton}`),
      g.querySelector('button[aria-label^="Delete repository"]'),
      g.querySelector(`.${styles.deleteButton}`),
    ];
  };

  it('hides all five on a wide window over remote access', async () => {
    await mountWith(1200, true);
    expect(entries()).toEqual([null, null, null, null, null]);
    expect(group('alpha').querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
  });

  it('keeps all five on a wide window of the Mac', async () => {
    await mountWith(1200, false);
    for (const el of entries()) expect(el).not.toBeNull();
  });

  it('hides all five on the narrow screen', async () => {
    await mountWith(390, false);
    expect(entries()).toEqual([null, null, null, null, null]);
  });
});

describe('over a remote connection (docs/design.md §94)', () => {
  const offered = () => ({
    newSession: container.querySelector(`.${styles.newSessionRow}`) !== null,
    repoAdd: container.querySelector(`.${styles.repoAddButton}`) !== null,
    repoSettings: container.querySelector(`.${styles.repoSettingsButton}`) !== null,
    repoDelete: container.querySelector(`.${styles.repoDeleteButton}`) !== null,
    sessionDelete: container.querySelector(`.${styles.deleteButton}`) !== null,
  });

  it('offers New session, the repository buttons and the session ✕ on a wide local page', async () => {
    useAppStore.setState({ windowWidth: 1920 });
    await mount();
    expect(offered()).toEqual({ newSession: true, repoAdd: true, repoSettings: true, repoDelete: true, sessionDelete: true });
  });

  it('offers none of them on a wide page opened through a .ts.net host', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    useAppStore.setState({ windowWidth: 1920 });
    await mount();
    expect(offered()).toEqual({ newSession: false, repoAdd: false, repoSettings: false, repoDelete: false, sessionDelete: false });
    expect(group('alpha')).not.toBeNull();
  });
});

describe('the trailing element over a remote connection and on the narrow screen (docs/design.md §94)', () => {
  const chip = () => container.querySelector('[data-testid="trailing"]');
  const newRow = () => container.querySelector(`.${styles.newSessionRow}`);
  const withChip = () => createElement('span', { 'data-testid': 'trailing' }, 'chip');

  it('keeps the chip on a wide .ts.net page, without New session', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    useAppStore.setState({ windowWidth: 1920 });
    await mount(1, withChip());
    expect(chip()).not.toBeNull();
    expect(newRow()).toBeNull();
  });

  it('has neither the chip nor New session on a narrow local page', async () => {
    useAppStore.setState({ windowWidth: 390 });
    await mount(1, withChip());
    expect(chip()).toBeNull();
    expect(newRow()).toBeNull();
  });

  it('has both on a wide local page', async () => {
    useAppStore.setState({ windowWidth: 1920 });
    await mount(1, withChip());
    expect(chip()).not.toBeNull();
    expect(newRow()).not.toBeNull();
  });
});
