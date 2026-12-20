// @vitest-environment happy-dom
//
// The Develop mode's worktree list (docs/design.md §59 「画面」): its order, the marks of what each
// Claude is doing, selecting and the row menu.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RepoRecord, SessionRecord } from '../../api/types';
import { buildDevelopGroups } from '../../lib/develop';
import { DevelopList } from './DevelopList';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const repo = (id: number, name: string): RepoRecord => ({
  id,
  develop_position: null,
  path: `/r/${name}`,
  owner: 'noi',
  name,
  worktree_root: null,
  created_at: '2026-09-01T09:00:00Z',
  effective_worktree_root: '/w',
  develop_worktree_dir: `/d/${name}`,
  develop_worktree_dir_display: `~/d/${name}`,
  clone_branch: null,
  clone_session_id: null,
  clone_missing: false,
  display_path: `~/r/${name}`,
  default_base_ref: 'origin/main',
  default_base_ref_source: 'origin_head',
  setup_script: null,
});

const worktree = (id: number, repoId: number, dir: string, branch: string): SessionRecord => ({
  id,
  develop_position: null,
  repo_id: repoId,
  kind: { type: 'local_branch', name: branch },
  title: null,
  base_ref: 'origin/main',
  head_sha: 'a'.repeat(40),
  head_unborn: false,
  merge_base_sha: 'b'.repeat(40),
  worktree_path: `/d/${dir}`,
  worktree_mode: 'develop',
  develop: true,
  branch_pr: null,
  branch_pr_branch: null,
  develop_owns_branch: true,
  created_at: '2026-09-01T09:00:00Z',
  updated_at: '2026-09-01T09:00:00Z',
  last_opened_at: '2026-09-01T09:00:00Z',
  remote_head: null,
  review_state: null,
  checks_state: null,
  checks_sha: null,
  conflict_state: null,
  conflict_sha: null,
  pr_state: null,
  pr_draft: null,
  head_label: null,
  setup: null,
});

const groups = buildDevelopGroups(
  [
    worktree(1, 1, 'i55-callers', 'noi/i55-callers'),
    worktree(2, 1, 'fix-login', 'noi/fix-login'),
    worktree(3, 2, 'demo-x', 'demo-x'),
    worktree(4, 2, 'zz-done', 'zz-done'),
  ],
  [{ ...repo(1, 'serpiff'), clone_branch: null }, { ...repo(2, 'serpiff-examples'), clone_branch: null }],
  [
    { session_id: 1, chat_id: 11, title: '', claude: 'busy', removing: false },
    { session_id: 2, chat_id: 21, title: '', claude: 'permission', removing: false },
    { session_id: 3, chat_id: 31, title: '', claude: 'idle', removing: false },
    { session_id: 4, chat_id: 41, title: '', claude: 'done', removing: false },
  ],
);

let container: HTMLDivElement;
let root: Root;
const onSelect = vi.fn();
const onNew = vi.fn();
const onNewIn = vi.fn();
const onDelete = vi.fn();
const onDeleteRepo = vi.fn();
const onAddChat = vi.fn();
const onCloseChat = vi.fn();

beforeEach(() => {
  onSelect.mockReset();
  onNew.mockReset();
  onNewIn.mockReset();
  onDelete.mockReset();
  onDeleteRepo.mockReset();
  onAddChat.mockReset();
  onCloseChat.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount(selectedId: number | null = 2, selectedChatId: number | null = 21) {
  await act(async () => {
    root.render(createElement(DevelopList, { groups, selectedId, selectedChatId, onSelect, onNew, onNewIn, onDelete, onAddChat, onCloseChat }));
  });
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('DevelopList', () => {
  it('has the owner avatar (the repo icon once it fails to load) and a hover "+" in each repository heading; the "+" asks for a new worktree in that repository', async () => {
    await mount();
    const h = container.querySelectorAll('section')[1]!;
    const img = h.querySelector('img')!;
    const heading = img.parentElement!;
    expect(img.getAttribute('src')).toBe('https://github.com/noi.png?size=24');
    expect(img.getAttribute('alt')).toBe('');
    expect(heading.querySelectorAll('svg')).toHaveLength(1); // the "+" only
    await act(async () => {
      img.dispatchEvent(new Event('error'));
    });
    expect(h.querySelector('img')).toBeNull();
    expect(heading.querySelectorAll('svg')).toHaveLength(2); // the repo icon and the "+"
    expect(container.querySelectorAll('section')[0]!.querySelector('img')).not.toBeNull(); // per repository
    const plus = h.querySelector<HTMLButtonElement>('button[aria-label^="New worktree"]')!;
    expect(plus.getAttribute('aria-label')).toBe('New worktree in serpiff-examples');
    expect(plus.tabIndex).toBe(-1);
    await click(plus);
    expect(onNewIn).toHaveBeenCalledWith(2);
    expect(onNew).not.toHaveBeenCalled();
  });

  it('groups by repository name and orders the worktrees by name', async () => {
    await mount();
    const headings = [...container.querySelectorAll('h3')].map((h) => h.textContent);
    expect(headings).toEqual(['serpiff', 'serpiff-examples']);
    const names = [...container.querySelectorAll('button[title^="/d/"]')].map((b) => b.firstElementChild!.textContent);
    expect(names).toEqual(['fix-login', 'i55-callers', 'demo-x', 'zz-done']);
  });

  it('shows the branch under the name', async () => {
    await mount();
    const row = container.querySelector('button[title="/d/fix-login"]')!;
    expect(row.textContent).toBe('fix-loginnoi/fix-login');
  });

  it('marks a worktree waiting for a permission, one answering, and one finished (a bell); none for idle', async () => {
    await mount();
    const marks = [...container.querySelectorAll('[role="img"]')].map((m) => [m.getAttribute('data-mark'), m.getAttribute('aria-label')]);
    expect(marks).toEqual([
      ['permission', 'Claude is waiting for your answer'],
      ['busy', 'Claude is working'],
      ['done', 'Finished — waiting for you'],
    ]);
    // The done mark is a bell (an SVG), not a dot.
    expect(container.querySelector('[data-mark="done"] svg')?.getAttribute('width')).toBe('12');
    // The row of the idle one (demo-x) has none.
    const demo = container.querySelector('button[title="/d/demo-x"]')!.parentElement!;
    expect(demo.querySelector('[role="img"]')).toBeNull();
  });

  it('marks the open worktree as current and selects another on click', async () => {
    await mount(2, 21);
    expect(container.querySelector('button[title="/d/fix-login"]')!.getAttribute('aria-current')).toBe('true');
    expect(container.querySelector('button[title="/d/demo-x"]')!.getAttribute('aria-current')).toBeNull();
    await click(container.querySelector('button[title="/d/demo-x"]')!);
    expect(onSelect.mock.calls[0]![0].session.id).toBe(3);
  });

  it('the + asks for a new worktree', async () => {
    await mount();
    await click(container.querySelector('button[aria-label="New worktree"]')!);
    expect(onNew).toHaveBeenCalledTimes(1);
  });

  it('a row\'s … menu has Delete, which asks to delete that worktree', async () => {
    await mount();
    await click(container.querySelector('button[aria-label="Actions for demo-x"]')!);
    const item = [...document.querySelectorAll('[role="menuitem"]')].find((i) => i.textContent === 'Delete')!;
    await click(item);
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onDelete.mock.calls[0]![0].session.id).toBe(3);
  });
});

describe('DevelopList with several chats in a worktree (docs/design.md §59)', () => {
  const two = buildDevelopGroups(
    [worktree(1, 1, 'fix-login', 'noi/fix-login'), worktree(2, 1, 'other', 'noi/other')],
    [{ ...repo(1, 'serpiff'), clone_branch: null }],
    [
      { session_id: 1, chat_id: 11, title: 'Fix the login bug', claude: 'busy', removing: false },
      { session_id: 1, chat_id: 12, title: '', claude: 'permission', removing: false },
      { session_id: 2, chat_id: 21, title: 'Not shown', claude: null, removing: false },
    ],
  );
  const mountTwo = async (selectedId: number | null, selectedChatId: number | null) => {
    await act(async () => {
      root.render(createElement(DevelopList, { groups: two, selectedId, selectedChatId, onSelect, onNew, onNewIn, onDelete, onAddChat, onCloseChat }));
    });
  };

  it('makes a row per chat, the second line the chat\'s name (the branch is in the title), and the marks per chat', async () => {
    await mountTwo(1, 12);
    const rows = [...container.querySelectorAll('button[title$="/d/fix-login"]')];
    // The first row of a worktree has its name and the chat's name; the next ones the chat's name only (the invisible sizer keeps the height).
    expect(rows[0]!.textContent).toBe('fix-loginFix the login bug');
    expect(rows[1]!.textContent!.replace(/\u00a0/g, '')).toBe('New session');
    expect(rows[1]!.textContent).not.toContain('fix-login');
    expect(rows[1]!.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(rows[0]!.getAttribute('title')).toBe('noi/fix-login — /d/fix-login');
    // A worktree with one chat is as it was.
    expect(container.querySelector('button[title="/d/other"]')!.textContent).toBe('othernoi/other');
    expect(rows.map((r) => r.getAttribute('aria-current'))).toEqual([null, 'true']);
    expect([...container.querySelectorAll('[role="img"]')].map((m) => m.getAttribute('data-mark'))).toEqual(['busy', 'permission']);
  });

  it('the add-session button is only on the first row of a worktree, asks for a chat in it and does not choose the row', async () => {
    await mountTwo(2, 21);
    const adds = [...container.querySelectorAll('button[aria-label^="New session in "]')];
    // 2 worktrees: one add-session button each, on the first row (the second row of fix-login has none, only a space of the same width).
    expect(adds.map((b) => b.getAttribute('aria-label'))).toEqual(['New session in fix-login', 'New session in other']);
    expect(container.querySelectorAll('button[aria-label="Actions for fix-login"]')).toHaveLength(2);
    await click(adds[0]!);
    expect(onAddChat).toHaveBeenCalledTimes(1);
    expect(onAddChat.mock.calls[0]![0]).toMatchObject({ chatId: 11, isFirst: true });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('Close session is above Delete on the first row, also in a worktree with one chat; the next rows have Close session only', async () => {
    await mountTwo(1, 11);
    await click(container.querySelectorAll('button[aria-label="Actions for fix-login"]')[0]!);
    const items = [...document.querySelectorAll('[role="menuitem"]')] as HTMLElement[];
    expect(items.map((i) => i.textContent)).toEqual(['Close session', 'Delete']);
    await click(items[0]!);
    expect(onCloseChat.mock.calls[0]![0]).toMatchObject({ chatId: 11 });
    await click(container.querySelectorAll('button[aria-label="Actions for fix-login"]')[1]!);
    const second = [...document.querySelectorAll('[role="menuitem"]')] as HTMLElement[];
    expect(second.map((i) => i.textContent)).toEqual(['Close session']);
    await click(second[0]!);
    expect(onCloseChat.mock.calls[1]![0]).toMatchObject({ chatId: 12 });
    await click(container.querySelector('button[aria-label="Actions for other"]')!);
    expect([...document.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent)).toEqual(['Close session', 'Delete']);
  });
});

describe('DevelopList row with no chat yet', () => {
  it('has no Close session (the session is not connected yet), only Delete', async () => {
    const noChat = buildDevelopGroups([worktree(1, 1, 'fix-login', 'noi/fix-login')], [{ ...repo(1, 'serpiff'), clone_branch: null }], []);
    await act(async () => {
      root.render(createElement(DevelopList, { groups: noChat, selectedId: 1, onSelect, onNew, onNewIn, onDelete, onAddChat, onCloseChat }));
    });
    await click(container.querySelector('button[aria-label="Actions for fix-login"]')!);
    expect([...document.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent)).toEqual(['Delete']);
  });
});

describe('DevelopList default-branch rows', () => {
  const clonePath = (r: RepoRecord): RepoRecord => ({ ...r, clone_branch: 'main' });
  const withClone = buildDevelopGroups(
    [worktree(1, 1, 'fix-login', 'noi/fix-login')],
    [clonePath(repo(1, 'serpiff')), clonePath(repo(2, 'empty'))],
    undefined,
  );

  it('puts the repository\'s clone first, shows a repository with no worktree, and has no menu on it', async () => {
    await act(async () => {
      root.render(createElement(DevelopList, { groups: withClone, selectedId: 1, onSelect, onNew, onNewIn, onDelete, onAddChat, onCloseChat }));
    });
    expect([...container.querySelectorAll('h3')].map((h) => h.textContent)).toEqual(['empty', 'serpiff']);
    const rows = [...container.querySelectorAll('nav button[data-row-key]')].filter((b) => b.children.length === 2).map((b) => b.firstElementChild!.textContent);
    // The clone's row is named by its branch; its second line is the clone's directory name.
    expect(rows).toEqual(['main', 'main', 'fix-login']);
    const seconds = [...container.querySelectorAll('nav button[data-row-key]')].filter((b) => b.children.length === 2).map((b) => b.lastElementChild!.textContent);
    expect(seconds.slice(0, 2)).toEqual(['empty', 'serpiff']);
    expect(container.querySelector('button[aria-label="Actions for main"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Actions for fix-login"]')).not.toBeNull();
  });

  it('the clone\'s row with a chat has Close session only (no Delete)', async () => {
    const g = buildDevelopGroups(
      [worktree(1, 1, 'serpiff', 'main')],
      [{ ...repo(1, 'serpiff'), path: '/d/serpiff', clone_branch: 'main', clone_session_id: 1 }],
      [{ session_id: 1, chat_id: 11, title: '', claude: null, removing: false }],
    );
    await act(async () => {
      root.render(createElement(DevelopList, { groups: g, selectedId: 1, selectedChatId: 11, onSelect, onNew, onNewIn, onDelete, onAddChat, onCloseChat }));
    });
    await click(container.querySelector('button[aria-label="Actions for main"]')!);
    expect([...document.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent)).toEqual(['Close session']);
  });

  it('choosing a row that has no session passes the row on', async () => {
    await act(async () => {
      root.render(createElement(DevelopList, { groups: withClone, selectedId: 1, onSelect, onNew, onNewIn, onDelete, onAddChat, onCloseChat }));
    });
    await click(container.querySelector('button[title="/r/empty"]')!);
    expect(onSelect.mock.calls[0]![0]).toMatchObject({ session: null, repoId: 2 });
  });
});

describe('DevelopList PR badge (docs/design.md §59 「ブランチの PR の印」)', () => {
  const withPr = (id: number, dir: string, over: Partial<SessionRecord>): SessionRecord => ({ ...worktree(id, 1, dir, `noi/${dir}`), ...over });
  const mountGroups = async (g: ReturnType<typeof buildDevelopGroups>) => {
    await act(async () => {
      root.render(createElement(DevelopList, { groups: g, selectedId: 1, onSelect, onNew, onNewIn, onDelete, onAddChat, onCloseChat }));
    });
  };
  const badges = () => [...container.querySelectorAll('[data-state]')];

  it('shows the state, number and title under the name in place of the branch, as a mark that is not a link', async () => {
    await mountGroups(
      buildDevelopGroups(
        [
          withPr(1, 'a', { branch_pr: { number: 11, title: 'Open one', state: 'open', head_sha: null } }),
          withPr(2, 'b', { branch_pr: { number: 12, title: 'Draft one', state: 'draft', head_sha: null } }),
          withPr(3, 'c', { branch_pr: { number: 13, title: 'Merged one', state: 'merged', head_sha: null } }),
          withPr(4, 'd', { branch_pr: { number: 14, title: 'Closed one', state: 'closed', head_sha: null } }),
          withPr(5, 'e', {}),
        ],
        [{ ...repo(1, 'serpiff'), clone_branch: null }],
        [],
      ),
    );
    expect(badges().map((b) => [b.getAttribute('data-state'), b.getAttribute('aria-label'), b.getAttribute('title'), b.textContent])).toEqual([
      ['open', '#11 Open one (Open)', '#11 Open one (Open)', '#11'],
      ['draft', '#12 Draft one (Draft)', '#12 Draft one (Draft)', '#12'],
      ['merged', '#13 Merged one (Merged)', '#13 Merged one (Merged)', '#13'],
      ['closed', '#14 Closed one (Closed)', '#14 Closed one (Closed)', '#14'],
    ]);
    expect(container.querySelector('a')).toBeNull();
    expect(container.querySelector('nav button [data-state]')).not.toBeNull();
    const row = container.querySelector('button[title="/d/a"]')!;
    // With a PR the 2nd line is the badge alone (the branch is in the header).
    expect(row.textContent).toBe('a#11');
  });

  it('with 2 chats it is right of the worktree\'s name on the first row only', async () => {
    await mountGroups(
      buildDevelopGroups(
        [withPr(1, 'a', { branch_pr: { number: 11, title: 'T', state: 'open', head_sha: null } })],
        [{ ...repo(1, 'serpiff'), clone_branch: null }],
        [
          { session_id: 1, chat_id: 11, title: 'First chat', claude: null, removing: false },
          { session_id: 1, chat_id: 12, title: 'Second chat', claude: null, removing: false },
        ],
      ),
    );
    expect(badges()).toHaveLength(1);
    const rows = [...container.querySelectorAll('nav button[title$="/d/a"]')];
    expect(rows[0]!.textContent).toBe('a#11First chat');
    expect(rows[1]!.querySelector('[data-state]')).toBeNull();
  });

  it('an adopted pull request\'s `#N` column is the badge: saved state, open when not read yet', async () => {
    const pull = (id: number, number: number, prState: SessionRecord['pr_state']): SessionRecord => ({
      ...worktree(id, 1, `p${number}`, 'x'),
      kind: { type: 'pull_request', number },
      title: `PR ${number}`,
      pr_state: prState,
    });
    const draft = { ...pull(4, 24, 'open'), pr_draft: true };
    await mountGroups(buildDevelopGroups([pull(1, 21, 'merged'), pull(2, 22, null), pull(3, 23, 'closed'), draft], [{ ...repo(1, 'serpiff'), clone_branch: null }], []));
    expect(badges().map((b) => [b.getAttribute('data-state'), b.getAttribute('aria-label')])).toEqual([
      ['merged', '#21 PR 21 (Merged)'],
      ['open', '#22 PR 22 (Open)'],
      ['closed', '#23 PR 23 (Closed)'],
      ['draft', '#24 PR 24 (Draft)'],
    ]);
    // The `#N` is not there twice.
    expect(container.querySelector('button[title="/d/p21"]')!.textContent).toBe('p21#21');
  });

  it('is not shown on the clone\'s row while the clone is on another branch than the session\'s, nor on a row with no session', async () => {
    const stored = { number: 31, title: 'Old', state: 'open' as const, head_sha: null };
    const clone = (cloneBranch: string) =>
      buildDevelopGroups(
        [{ ...worktree(1, 1, 'serpiff', 'noi/x'), branch_pr: stored }],
        [{ ...repo(1, 'serpiff'), path: '/d/serpiff', clone_branch: cloneBranch, clone_session_id: 1 }, { ...repo(2, 'empty'), clone_branch: 'main' }],
        [],
      );
    await mountGroups(clone('main'));
    expect(badges()).toHaveLength(0);
    await mountGroups(clone('noi/x'));
    expect(badges().map((b) => b.getAttribute('data-state'))).toEqual(['open']);
  });
});

describe('DevelopList Checks mark (Issue #1152, docs/design.md §29 「Develop の一覧」)', () => {
  const PR_HEAD = 'c'.repeat(40);
  const branchPr = (state: 'open' | 'draft' | 'closed' | 'merged', head_sha: string | null = PR_HEAD) => ({ number: 11, title: 'T', state, head_sha });
  const withChecks = (id: number, dir: string, over: Partial<SessionRecord>): SessionRecord => ({
    ...worktree(id, 1, dir, `noi/${dir}`),
    branch_pr: branchPr('open'),
    checks_sha: PR_HEAD,
    ...over,
  });
  const mountGroups = async (g: ReturnType<typeof buildDevelopGroups>) => {
    await act(async () => {
      root.render(createElement(DevelopList, { groups: g, selectedId: 1, onSelect, onNew, onNewIn, onDelete, onAddChat, onCloseChat }));
    });
  };
  const marks = () => [...container.querySelectorAll('[role="img"][aria-label^="Checks"]')].map((m) => m.getAttribute('aria-label'));
  const repos = [{ ...repo(1, 'serpiff'), clone_branch: null }];

  it('right of the PR badge for failing / pending / success; neutral, not read and another commit show nothing', async () => {
    await mountGroups(
      buildDevelopGroups(
        [
          withChecks(1, 'a', { checks_state: 'failing' }),
          withChecks(2, 'b', { checks_state: 'pending' }),
          withChecks(3, 'c', { checks_state: 'success', branch_pr: branchPr('draft') }),
          withChecks(4, 'd', { checks_state: 'neutral' }),
          withChecks(5, 'e', { checks_state: null, checks_sha: null }),
          withChecks(6, 'f', { checks_state: 'failing', checks_sha: 'd'.repeat(40) }),
          withChecks(7, 'g', { checks_state: 'failing', head_sha: PR_HEAD, checks_sha: 'a'.repeat(40) }),
        ],
        repos,
        [],
      ),
    );
    expect(marks()).toEqual(['Checks failing', 'Checks running', 'Checks passed']);
    const mark = container.querySelector('button[title="/d/a"] [role="img"][aria-label="Checks failing"]')!;
    expect(mark.getAttribute('title')).toBe('Checks failing');
    // After the badge in the same line.
    const badge = container.querySelector('button[title="/d/a"] [data-state="open"]')!;
    expect(badge.compareDocumentPosition(mark) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('is not shown for a merged / closed PR or a row with no PR head', async () => {
    await mountGroups(
      buildDevelopGroups(
        [
          withChecks(1, 'a', { checks_state: 'failing', branch_pr: branchPr('merged') }),
          withChecks(2, 'b', { checks_state: 'failing', branch_pr: branchPr('closed') }),
          withChecks(3, 'c', { checks_state: 'failing', branch_pr: branchPr('open', null), checks_sha: null }),
        ],
        repos,
        [],
      ),
    );
    expect(marks()).toEqual([]);
  });

  it('with 2 chats it is on the first row\'s first line only', async () => {
    await mountGroups(
      buildDevelopGroups(
        [withChecks(1, 'a', { checks_state: 'failing' })],
        repos,
        [
          { session_id: 1, chat_id: 11, title: 'First chat', claude: null, removing: false },
          { session_id: 1, chat_id: 12, title: 'Second chat', claude: null, removing: false },
        ],
      ),
    );
    expect(marks()).toEqual(['Checks failing']);
    const rows = [...container.querySelectorAll('nav button[title$="/d/a"]')];
    expect(rows[1]!.querySelector('[role="img"]')).toBeNull();
  });

  it('an adopted pull request shows its head\'s result next to `#N`; merged shows none', async () => {
    const pull = (id: number, number: number, prState: SessionRecord['pr_state']): SessionRecord => ({
      ...worktree(id, 1, `p${number}`, 'x'),
      kind: { type: 'pull_request', number },
      title: `PR ${number}`,
      pr_state: prState,
      checks_state: 'pending',
      checks_sha: 'a'.repeat(40),
    });
    await mountGroups(buildDevelopGroups([pull(1, 21, null), pull(2, 22, 'merged'), { ...pull(3, 23, 'open'), checks_sha: 'b'.repeat(40) }], repos, []));
    expect(marks()).toEqual(['Checks running']);
  });

  it('on the clone\'s row it follows the badge (hidden while the clone is on another branch)', async () => {
    const clone = (cloneBranch: string) =>
      buildDevelopGroups(
        [{ ...worktree(1, 1, 'serpiff', 'noi/x'), branch_pr: branchPr('open'), checks_state: 'success' as const, checks_sha: PR_HEAD }],
        [{ ...repo(1, 'serpiff'), path: '/d/serpiff', clone_branch: cloneBranch, clone_session_id: 1 }],
        [],
      );
    await mountGroups(clone('main'));
    expect(marks()).toEqual([]);
    await mountGroups(clone('noi/x'));
    expect(marks()).toEqual(['Checks passed']);
  });
});

describe('DevelopList conflict mark (Issue #1202, docs/design.md §59 「コンフリクトの印」)', () => {
  const PR_HEAD = 'c'.repeat(40);
  const branchPr = (state: 'open' | 'merged') => ({ number: 11, title: 'T', state, head_sha: PR_HEAD });
  const conflicting = (id: number, dir: string, over: Partial<SessionRecord> = {}): SessionRecord => ({
    ...worktree(id, 1, dir, `noi/${dir}`),
    branch_pr: branchPr('open'),
    conflict_state: 'conflicting',
    conflict_sha: PR_HEAD,
    ...over,
  });
  const mountGroups = async (g: ReturnType<typeof buildDevelopGroups>) => {
    await act(async () => {
      root.render(createElement(DevelopList, { groups: g, selectedId: 1, onSelect, onNew, onNewIn, onDelete, onAddChat, onCloseChat }));
    });
  };
  const conflictMarks = () => container.querySelectorAll('[role="img"][aria-label="Conflicts with the base branch"]');
  const repos = [{ ...repo(1, 'serpiff'), clone_branch: null }];

  it('right of the Checks mark; mergeable, another head and a merged PR show nothing', async () => {
    await mountGroups(
      buildDevelopGroups(
        [
          conflicting(1, 'a', { checks_state: 'failing', checks_sha: PR_HEAD }),
          conflicting(2, 'b', { conflict_state: 'mergeable' }),
          conflicting(3, 'c', { conflict_sha: 'd'.repeat(40) }),
          conflicting(4, 'd', { branch_pr: branchPr('merged') }),
        ],
        repos,
        [],
      ),
    );
    expect(conflictMarks()).toHaveLength(1);
    const row = container.querySelector('button[title="/d/a"]')!;
    const checks = row.querySelector('[role="img"][aria-label="Checks failing"]')!;
    const conflict = row.querySelector('[role="img"][aria-label="Conflicts with the base branch"]')!;
    expect(checks.compareDocumentPosition(conflict) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('with 2 chats it follows the Checks mark on the first row\'s first line', async () => {
    await mountGroups(
      buildDevelopGroups(
        [conflicting(1, 'a', { checks_state: 'failing', checks_sha: PR_HEAD })],
        repos,
        [
          { session_id: 1, chat_id: 11, title: 'First chat', claude: null, removing: false },
          { session_id: 1, chat_id: 12, title: 'Second chat', claude: null, removing: false },
        ],
      ),
    );
    expect(conflictMarks()).toHaveLength(1);
    const rows = [...container.querySelectorAll('nav button[title$="/d/a"]')];
    const checks = rows[0]!.querySelector('[role="img"][aria-label="Checks failing"]')!;
    const conflict = rows[0]!.querySelector('[role="img"][aria-label="Conflicts with the base branch"]')!;
    expect(checks.compareDocumentPosition(conflict) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(rows[1]!.querySelector('[role="img"]')).toBeNull();
  });

  it('an adopted pull request (badge `#N`) shows it too', async () => {
    const pull = (id: number, head: string): SessionRecord => ({
      ...worktree(id, 1, `p${id}`, 'x'),
      kind: { type: 'pull_request', number: 20 + id },
      title: `PR ${id}`,
      pr_state: 'open',
      head_sha: PR_HEAD,
      conflict_state: 'conflicting',
      conflict_sha: head,
    });
    await mountGroups(buildDevelopGroups([pull(1, PR_HEAD), pull(2, 'd'.repeat(40))], repos, []));
    expect(conflictMarks()).toHaveLength(1);
    expect(container.querySelector('button[title="/d/p1"] [role="img"][aria-label="Conflicts with the base branch"]')).not.toBeNull();
  });

  it('shows without a Checks mark too', async () => {
    await mountGroups(buildDevelopGroups([conflicting(1, 'a')], repos, []));
    expect(conflictMarks()).toHaveLength(1);
  });

  it('on the clone\'s row it follows the badge (hidden while the clone is on another branch)', async () => {
    const clone = (cloneBranch: string) =>
      buildDevelopGroups(
        [conflicting(1, 'serpiff', { kind: { type: 'local_branch', name: 'noi/x' } })],
        [{ ...repo(1, 'serpiff'), path: '/d/serpiff', clone_branch: cloneBranch, clone_session_id: 1 }],
        [],
      );
    await mountGroups(clone('main'));
    expect(conflictMarks()).toHaveLength(0);
    await mountGroups(clone('noi/x'));
    expect(conflictMarks()).toHaveLength(1);
  });
});

describe('DevelopList: a worktree being deleted (docs/design.md §59 「削除を裏で進める」)', () => {
  const sessions = [worktree(1, 1, 'i55-callers', 'noi/i55-callers'), worktree(2, 1, 'fix-login', 'noi/fix-login')];
  const repos = [repo(1, 'serpiff')];
  const status = [
    { session_id: 1, chat_id: 11, title: 'a', claude: 'busy' as const, removing: false },
    { session_id: 1, chat_id: 12, title: 'b', claude: 'busy' as const, removing: false },
    { session_id: 2, chat_id: 21, title: '', claude: 'permission' as const, removing: false },
  ];
  const mountGroups = async (g: ReturnType<typeof buildDevelopGroups>) => {
    await act(async () => {
      root.render(createElement(DevelopList, { groups: g, selectedId: 1, onSelect, onNew, onNewIn, onDelete, onAddChat, onCloseChat }));
    });
  };
  const mountDeleting = (removingStatusFor: number | null, deletingIds: number[] = []) =>
    mountGroups(
      buildDevelopGroups(
        sessions,
        repos,
        status.map((e) => ({ ...e, removing: e.session_id === removingStatusFor })),
        undefined,
        new Set(deletingIds),
      ),
    );
  const busyRows = () => [...container.querySelectorAll('div[aria-busy="true"]')];

  it('every row of the worktree (2 chats) is dimmed with a spinner and Deleting…, with no mark, menu or +', async () => {
    await mountDeleting(1);
    const rows = busyRows();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.textContent).toContain('Deleting…');
      expect(row.querySelector('[role="img"]')).toBeNull();
      expect(row.querySelector('[aria-label^="Actions for"]')).toBeNull();
      expect(row.querySelector('[aria-label^="New session in"]')).toBeNull();
      expect(row.querySelector('span[style*="width: 12px"]')).not.toBeNull();
    }
  });

  it('a pending DELETE of this window counts like the status', async () => {
    await mountDeleting(null, [2]);
    expect(busyRows()).toHaveLength(1);
    expect(busyRows()[0].textContent).toContain('fix-login');
  });

  it('cannot be chosen; the others still can', async () => {
    await mountDeleting(2);
    const row = container.querySelector('button[title="/d/fix-login"]') as HTMLButtonElement;
    expect(row.disabled).toBe(true);
    await click(row);
    expect(onSelect).not.toHaveBeenCalled();
    await click(container.querySelector('button[title^="noi/i55-callers"]')!);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});

describe('DevelopList: a worktree being made (docs/design.md §59 「作成を裏で進める」)', () => {
  const made = buildDevelopGroups(
    [worktree(1, 1, 'a-first', 'a-first'), worktree(2, 1, 'z-last', 'z-last')],
    [repo(1, 'serpiff')],
    [{ session_id: 1, chat_id: 11, title: '', claude: 'permission', removing: false }],
    undefined,
    undefined,
    [{ key: 'k1', repoId: 1, name: 'm-new', status: 'pending', sessionId: null }],
  );
  const show = async (selectedCreatingKey: string | null) => {
    await act(async () => {
      root.render(createElement(DevelopList, { groups: made, selectedId: null, selectedCreatingKey, onSelect, onNew, onNewIn, onDelete, onAddChat, onCloseChat }));
    });
  };
  const row = () => container.querySelector('div[aria-busy="true"] > button') as HTMLButtonElement;

  it('is a dimmed row with a spinner, the name and Creating…, between the worktrees by name, without menu, add-session button or marks', async () => {
    await show(null);
    const names = [...container.querySelectorAll('[data-worktree-card] [data-row-key]')].map((b) => b.querySelector('span span')?.textContent).filter(Boolean);
    expect(names).toEqual(['a-first', 'm-new', 'z-last']);
    expect(row().textContent).toBe('m-newCreating…');
    expect(row().disabled).toBe(false);
    expect(row().parentElement!.querySelector('[role="img"]')).toBeNull();
    expect(row().parentElement!.querySelectorAll('button')).toHaveLength(1);
    expect(row().parentElement!.className).toContain('rowCreating');
    // The row of a worktree that is not being made has its mark, add-session button and menu.
    const first = container.querySelector('button[title="/d/a-first"]')!.parentElement!;
    expect(first.querySelector('[role="img"]')).not.toBeNull();
    expect(first.querySelectorAll('button').length).toBeGreaterThan(1);
  });

  it('can be chosen, and is the current row only when its key is the selected one', async () => {
    await show(null);
    expect(row().getAttribute('aria-current')).toBeNull();
    await click(row());
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ creatingKey: 'k1', name: 'm-new', session: null }));
    await show('k1');
    expect(row().getAttribute('aria-current')).toBe('true');
    await show('other');
    expect(row().getAttribute('aria-current')).toBeNull();
  });

  describe('the repository heading\'s ✕ (Issue #1380)', () => {
    const mountWith = async (g: typeof groups) => {
      await act(async () => {
        root.render(createElement(DevelopList, { groups: g, selectedId: 2, selectedChatId: 21, onSelect, onNew, onNewIn, onDelete, onDeleteRepo, onAddChat, onCloseChat }));
      });
    };

    it('is a mouse-only button right of the +, and asks to delete that repository', async () => {
      await mountWith(groups);
      const section = container.querySelectorAll('section')[1]!;
      const buttons = [...section.querySelector('h3')!.parentElement!.querySelectorAll<HTMLButtonElement>('button[aria-label]')];
      expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(['New worktree in serpiff-examples', 'Delete repository serpiff-examples']);
      expect(buttons[1]!.tabIndex).toBe(-1);
      await click(buttons[1]!);
      expect(onDeleteRepo).toHaveBeenCalledTimes(1);
      expect(onDeleteRepo.mock.calls[0]![0].repo.id).toBe(2);
      expect(onNewIn).not.toHaveBeenCalled();
    });

    it('while the repository is being deleted: a spinner and Deleting… instead of + and ✕, and its rows cannot be opened and have no …', async () => {
      const deleting = buildDevelopGroups(
        [worktree(1, 1, 'i55-callers', 'noi/i55-callers'), worktree(3, 2, 'demo-x', 'demo-x')],
        [{ ...repo(1, 'serpiff'), clone_branch: null }, { ...repo(2, 'serpiff-examples'), clone_branch: null }],
        [
          { session_id: 1, chat_id: 11, title: '', claude: 'busy', removing: false },
          { session_id: 3, chat_id: 31, title: '', claude: 'idle', removing: false },
        ],
        undefined,
        undefined,
        undefined,
        new Set([1]),
      );
      await mountWith(deleting);
      const [gone, other] = [...container.querySelectorAll('section')];
      const heading = gone!.querySelector('h3')!.parentElement!;
      expect(heading.textContent).toContain('Deleting…');
      expect(heading.querySelector('button[aria-label]')).toBeNull(); // no `+` and `✕` (the fold toggle stays)
      const row = gone!.querySelector<HTMLButtonElement>('button[title="/d/i55-callers"]')!;
      expect(row.disabled).toBe(true);
      expect(gone!.querySelector('button[aria-haspopup="menu"]')).toBeNull();
      expect(gone!.querySelector('button[aria-label^="New session in"]')).toBeNull();
      await click(row);
      expect(onSelect).not.toHaveBeenCalled();
      // The other repository is as usual.
      expect(other!.querySelector('h3')!.parentElement!.textContent).not.toContain('Deleting…');
      expect(other!.querySelector('button[aria-label="Delete repository serpiff-examples"]')).not.toBeNull();
      expect(other!.querySelector<HTMLButtonElement>('button[title="/d/demo-x"]')!.disabled).toBe(false);
    });
  });

  describe('folding a repository (Issue #1502, docs/design.md §59 「リポジトリごとに畳む」)', () => {
    const mountFolded = async (collapsed: number[], onToggleRepo = vi.fn()) => {
      await act(async () => {
        root.render(createElement(DevelopList, { groups, selectedId: 2, selectedChatId: 21, onSelect, onNewIn, onDeleteRepo, collapsedRepos: new Set(collapsed), onToggleRepo }));
      });
      return onToggleRepo;
    };
    const toggle = (n: number) => container.querySelectorAll('section')[n]!.querySelector<HTMLButtonElement>('h3 button')!;

    it('has a toggle in the heading h3 (aria-expanded, aria-controls to the rows) that asks to fold; the "+" and "✕" do not', async () => {
      const onToggleRepo = await mountFolded([]);
      const section = container.querySelectorAll('section')[0]!;
      const button = toggle(0);
      expect(button.closest('h3')).not.toBeNull();
      expect(button.getAttribute('aria-expanded')).toBe('true');
      const rows = container.querySelector(`#${CSS.escape(button.getAttribute('aria-controls')!)}`)!;
      expect(section.contains(rows)).toBe(true);
      expect(rows.querySelectorAll('button[data-row-key]')).toHaveLength(2);
      expect(button.textContent).toBe('serpiff'); // no count and no mark while open
      expect(section.querySelector('h3')!.parentElement!.querySelector('[role="img"]')).toBeNull();
      await click(button);
      expect(onToggleRepo).toHaveBeenCalledWith(1);
      onToggleRepo.mockClear();
      await click(section.querySelector('button[aria-label="New worktree in serpiff"]')!);
      await click(section.querySelector('button[aria-label="Delete repository serpiff"]')!);
      expect(onNewIn).toHaveBeenCalledWith(1);
      expect(onDeleteRepo).toHaveBeenCalled();
      expect(onToggleRepo).not.toHaveBeenCalled();
    });

    it('a folded repository draws no rows (not even the chosen one), the worktree count and the strongest mark with counts', async () => {
      await mountFolded([1, 2]);
      const [first, second] = [...container.querySelectorAll('section')];
      expect(first!.querySelectorAll('button[data-row-key]')).toHaveLength(0);
      const button = toggle(0);
      expect(button.getAttribute('aria-expanded')).toBe('false');
      expect(button.hasAttribute('aria-controls')).toBe(false);
      expect(button.textContent).toBe('serpiff(2)');
      // serpiff: a permission wait and a busy Claude: the permission mark, with both counted.
      const mark = first!.querySelector('[role="img"]')!;
      expect(mark.getAttribute('aria-label')).toBe('1 waiting for permission, 1 working');
      expect(mark.getAttribute('title')).toBe('1 waiting for permission, 1 working');
      // serpiff-examples: idle and done: the bell.
      expect(second!.querySelector('[data-mark="done"]')!.getAttribute('aria-label')).toBe('1 finished');
    });

    it('marks a folded heading as the one whose hover shows `+` / `✕` only when it has them (otherwise the mark stays on hover)', async () => {
      const heading = (n: number) => container.querySelectorAll('section')[n]!.querySelector('h3')!.parentElement!;
      await mountFolded([1]);
      expect(heading(0).className).toMatch(/groupFolded/);
      expect(heading(1).className).not.toMatch(/groupFolded/); // open
      await act(async () => {
        root.render(createElement(DevelopList, { groups, selectedId: null, onSelect, collapsedRepos: new Set([1]), onToggleRepo: vi.fn() }));
      });
      expect(heading(0).className).not.toMatch(/groupFolded/);
      expect(container.querySelectorAll('section')[0]!.querySelector('[role="img"]')).not.toBeNull();
    });

    it('counts the first row of each worktree only, and a repository with no mark has none', async () => {
      const two = buildDevelopGroups(
        [worktree(1, 1, 'a', 'a')],
        [{ ...repo(1, 'serpiff'), clone_branch: null }],
        [
          { session_id: 1, chat_id: 11, title: 'x', claude: 'idle', removing: false },
          { session_id: 1, chat_id: 12, title: 'y', claude: 'idle', removing: false },
        ],
      );
      await act(async () => {
        root.render(createElement(DevelopList, { groups: two, selectedId: null, onSelect, collapsedRepos: new Set([1]), onToggleRepo: vi.fn() }));
      });
      expect(toggle(0).textContent).toBe('serpiff(1)');
      expect(container.querySelector('section [role="img"]')).toBeNull();
    });
  });
});

describe('DevelopList: the cards (docs/design.md §59 「カードと並べ替え」)', () => {
  const cardGroups = buildDevelopGroups(
    [worktree(1, 1, 'two-chats', 'two-chats'), worktree(2, 1, 'one-chat', 'one-chat'), worktree(9, 1, 'clone', 'main')],
    [{ ...repo(1, 'serpiff'), clone_branch: 'main', clone_session_id: 9 }],
    [
      { session_id: 1, chat_id: 11, title: 'A', claude: null, removing: false },
      { session_id: 1, chat_id: 12, title: 'B', claude: null, removing: false },
      { session_id: 2, chat_id: 21, title: '', claude: null, removing: false },
    ],
    undefined,
    undefined,
    [{ key: 'k1', repoId: 1, name: 'm-new', status: 'pending', sessionId: null }],
  );
  const mount = async (collapsed: number[] = []) => {
    await act(async () => {
      root.render(createElement(DevelopList, { groups: cardGroups, selectedId: null, onSelect, onToggleRepo: vi.fn(), collapsedRepos: new Set(collapsed) }));
    });
  };
  const cards = () => [...container.querySelectorAll<HTMLElement>('[data-worktree-card]')];

  it('wraps the rows of a worktree in one card, the default-branch row first, a worktree being made as a card of its own', async () => {
    await mount();
    expect(container.querySelectorAll('[data-repo-card]')).toHaveLength(1);
    const list = cards();
    expect(list).toHaveLength(4);
    expect(list[0].hasAttribute('data-clone')).toBe(true);
    expect(list[0].getAttribute('data-session-id')).toBe('9');
    expect(list.filter((c) => c.hasAttribute('data-clone'))).toHaveLength(1);
    const two = list.find((c) => c.getAttribute('data-session-id') === '1')!;
    expect(two.querySelectorAll('[data-row-key]')).toHaveLength(2);
    const one = list.find((c) => c.getAttribute('data-session-id') === '2')!;
    expect(one.querySelectorAll('[data-row-key]')).toHaveLength(1);
    const made = list.find((c) => c.getAttribute('data-creating-key') === 'k1')!;
    expect(made.querySelectorAll('[data-row-key]')).toHaveLength(1);
    expect(made.hasAttribute('data-session-id')).toBe(false);
  });

  it('has the cards inside what aria-controls points at, and none when folded', async () => {
    await mount();
    const toggle = container.querySelector<HTMLButtonElement>('h3 button')!;
    const controlled = container.querySelector(`#${CSS.escape(toggle.getAttribute('aria-controls')!)}`)!;
    expect(controlled.querySelectorAll('[data-worktree-card]')).toHaveLength(4);
    await mount([1]);
    expect(cards()).toHaveLength(0);
    expect(container.querySelectorAll('[data-repo-card]')).toHaveLength(1);
  });
});
