import { describe, expect, it } from 'vitest';

import type { BotRecord, DevelopStatusEntry, RepoRecord, SessionRecord, StandaloneChat } from '../api/types';
import {
  INITIAL_BRANCH_NAME,
  buildDevelopGroups,
  visibleCreating,
  withoutSessionlessRows,
  waitingBots,
  waitingStandalone,
  waitingChats,
  developMark,
  developPathPreview,
  developRowKey,
  developRowPr,
  developRowSubtitle,
  developPrHeaderState,
  developRowHasPrTarget,
  developRowTitle,
  developRows,
  mergeReadDiffersFromRow,
  prTargetSignature,
  sessionPrTarget,
  isValidDevelopName,
  nameFromBranch,
  resolveDevelopSelection,
  typeBranch,
  typeName,
  worktreeDirName,
} from './develop';

function aRepo(overrides: Partial<RepoRecord>): RepoRecord {
  return {
    id: 1,
    develop_position: null,
    path: '/repos/1',
    owner: 'noi',
    name: 'serpiff',
    worktree_root: null,
    created_at: '2024-01-01T00:00:00.000Z',
    effective_worktree_root: '/worktrees',
    develop_worktree_dir: '/home/u/serpiff/workspaces/serpiff',
    develop_worktree_dir_display: '~/serpiff/workspaces/serpiff',
    clone_branch: null,
    clone_session_id: null,
    clone_missing: false,
    display_path: '~/repos/1',
    default_base_ref: 'origin/main',
    default_base_ref_source: 'origin_head',
    setup_script: null,
    ...overrides,
  };
}

function aWorktree(id: number, repoId: number, dir: string, branch: string, over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    develop_position: null,
    repo_id: repoId,
    kind: { type: 'local_branch', name: branch },
    title: null,
    base_ref: 'origin/main',
    head_sha: 'a'.repeat(40),
    head_unborn: false,
    merge_base_sha: 'b'.repeat(40),
    worktree_path: `/home/u/serpiff/workspaces/x/${dir}`,
    worktree_mode: 'develop',
    develop: true,
    branch_pr: null,
    branch_pr_branch: null,
    develop_owns_branch: true,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
    last_opened_at: '2024-01-01T00:00:00.000Z',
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
    ...over,
  };
}

describe('buildDevelopGroups', () => {
  const repos = [aRepo({ id: 1, name: 'serpiff' }), aRepo({ id: 2, name: 'examples', owner: 'noi' }), aRepo({ id: 3, name: 'empty' })];

  it('lists only the sessions of the Develop list, grouped by repository', () => {
    const sessions = [
      aWorktree(1, 1, 'fix-login', 'noi/fix-login'),
      aWorktree(2, 1, 'review-only', 'x', { develop: false, worktree_mode: 'managed' }),
      aWorktree(3, 2, 'demo-x', 'demo-x'),
    ];
    const groups = buildDevelopGroups(sessions, repos, undefined);
    expect(groups.map((g) => g.repo.name)).toEqual(['examples', 'serpiff']);
    expect(groups.flatMap((g) => g.rows.map((r) => r.session?.id))).toEqual([3, 1]);
  });

  it('orders by repository name, then by worktree name', () => {
    const sessions = [
      aWorktree(1, 1, 'i55-callers', 'a'),
      aWorktree(2, 1, 'fix-login', 'b'),
      aWorktree(3, 1, 'i9-x', 'c'),
      aWorktree(4, 2, 'zzz', 'd'),
      aWorktree(5, 2, 'aaa', 'e'),
    ];
    const rows = developRows(buildDevelopGroups(sessions, repos, undefined));
    expect(rows.map((r) => `${r.repoId}:${r.name}`)).toEqual(['2:aaa', '2:zzz', '1:fix-login', '1:i9-x', '1:i55-callers']);
  });

  it('takes the name from the directory and the branch from the session', () => {
    const [row] = developRows(buildDevelopGroups([aWorktree(1, 1, 'fix-login', 'noi/fix-login')], repos, undefined));
    expect(row!.name).toBe('fix-login');
    expect(row!.branch).toBe('noi/fix-login');
  });

  it('a pull request session that was adopted shows #N as its branch', () => {
    const pr = aWorktree(1, 1, 'pr-12', 'x', { kind: { type: 'pull_request', number: 12 } });
    expect(developRows(buildDevelopGroups([pr], repos, undefined))[0]!.branch).toBe('#12');
  });

  it('puts the status of Claude on each row: idle, busy, permission, done, or none', () => {
    const sessions = [aWorktree(1, 1, 'a', 'a'), aWorktree(2, 1, 'b', 'b'), aWorktree(3, 1, 'c', 'c'), aWorktree(4, 1, 'd', 'd'), aWorktree(5, 1, 'e', 'e')];
    const status: DevelopStatusEntry[] = [
      { session_id: 1, chat_id: 10, title: '', claude: 'idle', removing: false },
      { session_id: 2, chat_id: 20, title: '', claude: 'busy', removing: false },
      { session_id: 3, chat_id: 30, title: '', claude: 'permission', removing: false },
      { session_id: 4, chat_id: 40, title: '', claude: null, removing: false },
      { session_id: 5, chat_id: 50, title: '', claude: 'done', removing: false },
    ];
    const rows = developRows(buildDevelopGroups(sessions, repos, status));
    expect(rows.map((r) => r.claude)).toEqual(['idle', 'busy', 'permission', null, 'done']);
    // The marks: a dot for permission and busy, a bell for done.
    expect(rows.map((r) => developMark(r.claude))).toEqual([null, 'busy', 'permission', null, 'done']);
    // Before the status has answered, no marks.
    expect(developRows(buildDevelopGroups(sessions, repos, undefined)).every((r) => r.claude === null)).toBe(true);
  });

  it('leaves out a session whose repository is not known yet, and has no group for an empty repository', () => {
    const groups = buildDevelopGroups([aWorktree(1, 99, 'a', 'a')], repos, undefined);
    expect(groups).toEqual([]);
  });

  it('adds the tail of the path to the heading of a repository that shares its name', () => {
    const twin = [aRepo({ id: 1, display_path: '~/a/serpiff' }), aRepo({ id: 2, display_path: '~/b/serpiff' })];
    const labels = new Map([
      [1, { name: 'noi/serpiff', suffix: 'a/serpiff', title: '~/a/serpiff' }],
      [2, { name: 'noi/serpiff', suffix: 'b/serpiff', title: '~/b/serpiff' }],
    ]);
    const groups = buildDevelopGroups([aWorktree(1, 1, 'x', 'x'), aWorktree(2, 2, 'y', 'y')], twin, undefined, labels);
    expect(groups.map((g) => g.heading)).toEqual(['serpiff · a/serpiff', 'serpiff · b/serpiff']);
  });
});

describe('a row per chat (docs/design.md §59 「1 つのワークツリーで複数のセッション」)', () => {
  const repos = [aRepo({ id: 1 })];
  const entry = (session_id: number, chat_id: number, title = '', claude: DevelopStatusEntry['claude'] = null): DevelopStatusEntry => ({
    session_id,
    chat_id,
    title,
    claude,
    removing: false,
  });

  it('makes a row per chat in the worktree\'s place, ordered by the chat id; the marks are per chat', () => {
    const sessions = [aWorktree(2, 1, 'b', 'b'), aWorktree(1, 1, 'a', 'a')];
    const rows = developRows(
      buildDevelopGroups(sessions, repos, [entry(2, 21), entry(1, 12, 'Second', 'busy'), entry(1, 11, 'First', 'permission')]),
    );
    expect(rows.map((r) => [r.name, r.chatId, r.claude, r.chatCount])).toEqual([
      ['a', 11, 'permission', 2],
      ['a', 12, 'busy', 2],
      ['b', 21, null, 1],
    ]);
    expect(new Set(rows.map(developRowKey)).size).toBe(3);
  });

  it('a session with no chat saved is one row with no chat', () => {
    const rows = developRows(buildDevelopGroups([aWorktree(1, 1, 'a', 'a')], repos, [entry(2, 21)]));
    expect(rows.map((r) => [r.chatId, r.chatCount])).toEqual([[null, 1]]);
  });

  it('the second line is the branch, or from 2 chats the chat\'s name (New session while it has none)', () => {
    const rows = developRows(
      buildDevelopGroups([aWorktree(1, 1, 'a', 'noi/a'), aWorktree(2, 1, 'b', 'noi/b')], repos, [entry(1, 11, 'Fix it'), entry(1, 12), entry(2, 21, 'Not shown')]),
    );
    expect(rows.map((r) => developRowSubtitle(r, 'New session'))).toEqual(['Fix it', 'New session', 'noi/b']);
    expect(developRowTitle(rows[0]!)).toBe('noi/a — /home/u/serpiff/workspaces/x/a');
    expect(developRowTitle(rows[2]!)).toBe('/home/u/serpiff/workspaces/x/b');
  });

  it('the clone\'s session has its chats first, as rows', () => {
    const clone = aWorktree(5, 1, 'x', 'main', { worktree_path: '/clones/serpiff', worktree_mode: 'external' });
    const rows = developRows(
      buildDevelopGroups([aWorktree(6, 1, 'w', 'w'), clone], [aRepo({ id: 1, clone_branch: 'main', clone_session_id: 5 })], [entry(5, 51), entry(5, 52), entry(6, 61)]),
    );
    expect(rows.map((r) => [r.isClone, r.chatId])).toEqual([[true, 51], [true, 52], [false, 61]]);
    expect(rows.map((r) => r.isFirst)).toEqual([true, false, true]);
    // From 2 chats the second line is the chat's name; with 1 it is the clone's directory name.
    expect(developRowSubtitle(rows[0]!, 'Untitled')).toBe('Untitled');
    expect(developRowSubtitle(rows[0]!, 'Untitled')).not.toBe('x');
  });

  it('Delete is on the first row of a worktree only; a clone that is gone keeps that too', () => {
    const rows = developRows(buildDevelopGroups([aWorktree(1, 1, 'a', 'noi/a')], repos, [entry(1, 11), entry(1, 12), entry(1, 13)]));
    expect(rows.map((r) => r.deletable)).toEqual([true, false, false]);
    // Closing the first chat makes the next one first, and Delete moves there.
    const closed = developRows(buildDevelopGroups([aWorktree(1, 1, 'a', 'noi/a')], repos, [entry(1, 12), entry(1, 13)]));
    expect(closed.map((r) => [r.chatId, r.deletable])).toEqual([[12, true], [13, false]]);
    const session = aWorktree(5, 1, 'x', 'main', { worktree_path: '/clones/serpiff', worktree_mode: 'external' });
    const gone = developRows(
      buildDevelopGroups([session], [aRepo({ id: 1, clone_branch: null, clone_session_id: 5, clone_missing: true })], [entry(5, 51), entry(5, 52)]),
    );
    expect(gone.map((r) => r.deletable)).toEqual([true, false]);
  });

  it('resolves to the remembered chat, else the first chat of the remembered worktree, else the first row', () => {
    const groups = buildDevelopGroups([aWorktree(1, 1, 'a', 'a'), aWorktree(2, 1, 'b', 'b')], repos, [entry(1, 11), entry(1, 12), entry(2, 21)]);
    expect(resolveDevelopSelection(groups, 1, 12)).toEqual({ sessionId: 1, chatId: 12 });
    expect(resolveDevelopSelection(groups, 1, 99)).toEqual({ sessionId: 1, chatId: 11 });
    expect(resolveDevelopSelection(groups, 1, 21)).toEqual({ sessionId: 1, chatId: 11 });
    expect(resolveDevelopSelection(groups, 2, null)).toEqual({ sessionId: 2, chatId: 21 });
    expect(resolveDevelopSelection(groups, 99, 12)).toEqual({ sessionId: 1, chatId: 11 });
  });
});

describe('resolveDevelopSelection', () => {
  const repos = [aRepo({ id: 1 })];
  const groups = buildDevelopGroups([aWorktree(4, 1, 'b', 'b'), aWorktree(5, 1, 'a', 'a')], repos, undefined);

  it('keeps the remembered worktree while it is in the list', () => {
    expect(resolveDevelopSelection(groups, 4)).toEqual({ sessionId: 4, chatId: null });
  });
  it('falls to the first row when it is gone or never was chosen', () => {
    expect(resolveDevelopSelection(groups, 99)).toEqual({ sessionId: 5, chatId: null });
    expect(resolveDevelopSelection(groups, null)).toEqual({ sessionId: 5, chatId: null });
  });
  it('is null with no worktree', () => {
    expect(resolveDevelopSelection([], 4)).toBeNull();
  });
});

describe('the New worktree dialog', () => {
  it('Name follows Branch until it is changed by hand', () => {
    let s = typeBranch(INITIAL_BRANCH_NAME, 'noi/f');
    s = typeBranch(s, 'noi/fix-login');
    expect(s.name).toBe('noi-fix-login');
    s = typeName(s, 'login');
    expect(s.nameEdited).toBe(true);
    s = typeBranch(s, 'noi/fix-login-2');
    expect(s.name).toBe('login');
    expect(s.branch).toBe('noi/fix-login-2');
    // Emptying Name by hand is also a hand edit: it stays empty.
    s = typeBranch(typeName(s, ''), 'other');
    expect(s.name).toBe('');
  });

  it('takes the name from the whole branch, `/` and the like turned into `-`', () => {
    expect(nameFromBranch('fix-login')).toBe('fix-login');
    expect(nameFromBranch('noi/fix-login')).toBe('noi-fix-login');
    expect(nameFromBranch('noi/i55/callers')).toBe('noi-i55-callers');
    expect(nameFromBranch(' feature/ログイン ')).toBe('feature');
    expect(nameFromBranch('a/ログイン/b')).toBe('a-b');
    expect(nameFromBranch('feat/a+b@c')).toBe('feat-a-b-c');
    expect(nameFromBranch('/tmp')).toBe('tmp');
    expect(nameFromBranch('ログイン')).toBe('');
    expect(nameFromBranch('')).toBe('');
    for (const branch of ['noi/fix-login', 'feat/a+b@c', 'x/.v1.2']) {
      const name = nameFromBranch(branch);
      if (name !== '') expect(isValidDevelopName(name), branch).toBe(true);
    }
  });

  it('shows where the worktree will be made', () => {
    expect(developPathPreview('~/serpiff/workspaces/serpiff', 'fix-login')).toBe('~/serpiff/workspaces/serpiff/fix-login');
    expect(developPathPreview('~/serpiff/workspaces/serpiff/', ' x ')).toBe('~/serpiff/workspaces/serpiff/x');
    expect(developPathPreview(undefined, 'x')).toBeNull();
  });

  it('accepts [A-Za-z0-9._-]+ starting with a letter or digit', () => {
    for (const ok of ['a', 'fix-login', 'i55.callers', 'A_1', '0x']) expect(isValidDevelopName(ok), ok).toBe(true);
    for (const bad of ['', '-a', '.a', '_a', 'a b', 'a/b', '日本']) expect(isValidDevelopName(bad), bad).toBe(false);
  });
});

describe('worktreeDirName', () => {
  it('is the last segment of the path', () => {
    expect(worktreeDirName('/a/b/fix-login')).toBe('fix-login');
    expect(worktreeDirName('/a/b/fix-login/')).toBe('fix-login');
    expect(worktreeDirName('C:\\a\\b')).toBe('b');
    expect(worktreeDirName('x')).toBe('x');
  });
});

describe('the default-branch row (docs/design.md §59)', () => {
  const clone = (id: number, name: string, branch: string | null, over: Partial<RepoRecord> = {}) =>
    aRepo({ id, name, path: `/clones/${name}`, clone_branch: branch, ...over });

  it('is the first row of every repository with a readable clone, also one with no worktree', () => {
    const repos = [clone(1, 'serpiff', 'main'), clone(2, 'orca', 'develop')];
    const groups = buildDevelopGroups([aWorktree(1, 1, 'fix-login', 'noi/fix-login')], repos, undefined);
    expect(groups.map((g) => g.repo.name)).toEqual(['orca', 'serpiff']);
    const orca = groups[0]!.rows;
    expect(orca).toHaveLength(1);
    expect(orca[0]).toMatchObject({ session: null, name: 'develop', path: '/clones/orca', branch: 'develop', isClone: true });
    expect(developRowSubtitle(orca[0]!, 'Untitled')).toBe('orca');
    const serpiff = groups[1]!.rows;
    expect(serpiff.map((r) => r.name)).toEqual(['main', 'fix-login']);
    expect(serpiff[0]!.isClone).toBe(true);
    expect(serpiff[1]!.isClone).toBe(false);
  });

  it('shows the branch the clone has checked out now, not main', () => {
    const [group] = buildDevelopGroups([], [clone(1, 'serpiff', 'noi/other')], undefined);
    expect(group!.rows[0]!.branch).toBe('noi/other');
  });

  it('is left out for a detached or missing clone, and so is a heading with nothing under it', () => {
    expect(buildDevelopGroups([], [clone(1, 'a', null)], undefined)).toEqual([]);
    expect(buildDevelopGroups([], [clone(1, 'a', 'main', { clone_missing: true })], undefined)).toEqual([]);
    const withWorktree = buildDevelopGroups([aWorktree(1, 1, 'x', 'x')], [clone(1, 'a', null)], undefined);
    expect(withWorktree[0]!.rows.map((r) => r.name)).toEqual(['x']);
  });

  it('the session the server names as the clone\'s is that row (not shown twice), keeping its mark', () => {
    const session = aWorktree(5, 1, 'ignored', 'main', { worktree_path: '/clones/serpiff/', worktree_mode: 'external' });
    const groups = buildDevelopGroups(
      [session, aWorktree(6, 1, 'w', 'w')],
      [clone(1, 'serpiff', 'main', { clone_session_id: 5 })],
      [{ session_id: 5, chat_id: 50, title: '', claude: 'busy', removing: false }],
    );
    const rows = groups[0]!.rows;
    expect(rows.map((r) => r.name)).toEqual(['main', 'w']);
    expect(developRowSubtitle(rows[0]!, 'Untitled')).toBe('serpiff');
    expect(developRowTitle(rows[0]!)).toBe('/clones/serpiff/');
    expect(rows[0]).toMatchObject({ isClone: true, claude: 'busy', deletable: false });
    expect(rows[0]!.session?.id).toBe(5);
    expect(rows.filter((r) => r.isClone)).toHaveLength(1);
    expect(rows[1]!.deletable).toBe(true);
  });

  it('the path is the server\'s to match: a session that reaches the clone another way is still the one row', () => {
    // `/Users/noi/dev/x` and `/Volumes/DISK/Users/noi/dev/x` are the same clone; the web does not compare them.
    const session = aWorktree(5, 1, 'x', 'main', { worktree_path: '/Volumes/DISK/Users/noi/dev/serpiff', worktree_mode: 'external' });
    const repo = clone(1, 'serpiff', 'main', { path: '/Users/noi/dev/serpiff', clone_session_id: 5 });
    const rows = developRows(buildDevelopGroups([session], [repo], undefined));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.isClone).toBe(true);
  });

  it('a clone that is detached or gone keeps its session row; a missing clone lets it be deleted', () => {
    const session = aWorktree(5, 1, 'x', 'main', { worktree_path: '/clones/serpiff', worktree_mode: 'external' });
    const detached = buildDevelopGroups([session], [clone(1, 'serpiff', null, { clone_session_id: 5 })], undefined);
    expect(detached[0]!.rows[0]).toMatchObject({ isClone: true, branch: 'main', deletable: false });
    const gone = buildDevelopGroups([session], [clone(1, 'serpiff', null, { clone_session_id: 5, clone_missing: true })], undefined);
    expect(gone[0]!.rows[0]).toMatchObject({ isClone: true, deletable: true });
  });

  it('a session of the clone that is not in the Develop list does not make the row a session row', () => {
    const review = aWorktree(5, 1, 'x', 'main', { worktree_path: '/clones/serpiff', worktree_mode: 'external', develop: false });
    const [group] = buildDevelopGroups([review], [clone(1, 'serpiff', 'main')], undefined);
    expect(group!.rows[0]!.session).toBeNull();
  });

  it('resolveDevelopSelection never picks a row without a session by itself', () => {
    const groups = buildDevelopGroups([aWorktree(4, 1, 'b', 'b')], [clone(1, 'a', 'main')], undefined);
    expect(resolveDevelopSelection(groups, null)).toEqual({ sessionId: 4, chatId: null });
    expect(resolveDevelopSelection(buildDevelopGroups([], [clone(1, 'a', 'main')], undefined), null)).toBeNull();
  });
});

describe('developRowPr of a clone session promoted to a pull request', () => {
  const promoted = aWorktree(1, 1, 'serpiff', 'x', { kind: { type: 'pull_request', number: 8 }, title: 'T', head_label: 'noi/feat', pr_state: 'open' });
  const rowFor = (cloneBranch: string | null) => {
    const groups = buildDevelopGroups([promoted], [aRepo({ path: '/d/serpiff', clone_branch: cloneBranch, clone_session_id: 1 })], undefined);
    return developRows(groups)[0]!;
  };

  it('shows the badge while the clone is on the PR\'s head branch', () => {
    expect(developRowPr(rowFor('noi/feat'))).toEqual({ number: 8, title: 'T', state: 'open', head_sha: null });
  });

  it('a draft pull request session shows the draft badge; closed and merged keep their own state, an unread one is open', () => {
    const state = (over: Partial<SessionRecord>) => {
      const groups = buildDevelopGroups([{ ...promoted, ...over }], [aRepo({ path: '/d/serpiff', clone_branch: 'noi/feat', clone_session_id: 1 })], undefined);
      return developRowPr(developRows(groups)[0]!)?.state;
    };
    expect(state({ pr_state: 'open', pr_draft: true })).toBe('draft');
    expect(state({ pr_state: 'open', pr_draft: false })).toBe('open');
    expect(state({ pr_state: 'open', pr_draft: null })).toBe('open');
    expect(state({ pr_state: null, pr_draft: null })).toBe('open');
    expect(state({ pr_state: 'closed', pr_draft: true })).toBe('closed');
    expect(state({ pr_state: 'merged', pr_draft: true })).toBe('merged');
  });

  it('hides it once the clone is on another branch or detached', () => {
    expect(developRowPr(rowFor('main'))).toBeNull();
    expect(developRowPr(rowFor(null))).toBeNull();
  });
});

// Issue #1167 (docs/design.md §68 「PR の対象の解決」「画面」「取り直し」)
describe('the pull request a worktree row works on', () => {
  const sha = (c: string) => c.repeat(40);
  const branchSession = (branch_pr: SessionRecord['branch_pr']) =>
    ({ id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: sha('c'), branch_pr, pr_state: null }) as unknown as SessionRecord;
  const prSession = (pr_state: SessionRecord['pr_state'] = 'open') =>
    ({ id: 2, kind: { type: 'pull_request', number: 9 }, head_sha: sha('d'), branch_pr: null, pr_state, title: 'T', head_label: null }) as unknown as SessionRecord;
  const row = (session: SessionRecord | null, isClone = false, branch = 'b') =>
    ({ session, repoId: 1, name: 'n', path: '/p', branch, claude: null, chatId: null, title: '', chatCount: 1, isFirst: true, isClone, deletable: true }) as unknown as Parameters<typeof developRowHasPrTarget>[0];

  it('a pull request session is its own target, with the session\'s head', () => {
    expect(sessionPrTarget(prSession())).toEqual({ number: 9, headSha: sha('d') });
  });

  it('a branch session\'s target is its branch_pr with the PR\'s head, not the worktree\'s', () => {
    expect(sessionPrTarget(branchSession({ number: 5, title: 'T', state: 'open', head_sha: sha('a') }))).toEqual({ number: 5, headSha: sha('a') });
  });

  it('a branch session has none without a branch_pr, or while its head is not recorded', () => {
    expect(sessionPrTarget(branchSession(null))).toBeNull();
    expect(sessionPrTarget(branchSession({ number: 5, title: 'T', state: 'open', head_sha: null }))).toBeNull();
  });

  it('the rail is for a row with a session, a pull request the row shows and a target', () => {
    expect(developRowHasPrTarget(row(branchSession({ number: 5, title: 'T', state: 'merged', head_sha: sha('a') })))).toBe(true);
    expect(developRowHasPrTarget(row(prSession('closed')))).toBe(true);
    expect(developRowHasPrTarget(row(null))).toBe(false);
    expect(developRowHasPrTarget(row(branchSession(null)))).toBe(false);
    expect(developRowHasPrTarget(row(branchSession({ number: 5, title: 'T', state: 'open', head_sha: null })))).toBe(false);
    // The clone's row on another branch than the saved PR's: its badge is not shown, so the rail is not either.
    const clone = branchSession({ number: 5, title: 'T', state: 'open', head_sha: sha('a') });
    expect(developRowHasPrTarget(row(clone, true, 'main'))).toBe(false);
  });

  it('the header button reads a draft as open', () => {
    const state = (s: 'open' | 'draft' | 'closed' | 'merged') => developPrHeaderState({ number: 1, title: '', state: s, head_sha: null });
    expect([state('open'), state('draft'), state('closed'), state('merged')]).toEqual(['open', 'open', 'closed', 'merged']);
  });

  it('the signature moves with the pull request\'s head and state, and not with the worktree\'s own head', () => {
    const a = branchSession({ number: 5, title: 'T', state: 'open', head_sha: sha('a') });
    const same = { ...a, head_sha: sha('e'), title: 'other' } as SessionRecord;
    const head = branchSession({ number: 5, title: 'T', state: 'open', head_sha: sha('f') });
    const state = branchSession({ number: 5, title: 'T', state: 'draft', head_sha: sha('a') });
    expect(prTargetSignature(same)).toBe(prTargetSignature(a));
    expect(prTargetSignature(head)).not.toBe(prTargetSignature(a));
    expect(prTargetSignature(state)).not.toBe(prTargetSignature(a));
    // A pull request session: its own head and `pr_state`.
    expect(prTargetSignature(prSession('open'))).not.toBe(prTargetSignature(prSession('merged')));
    expect(prTargetSignature({ ...prSession(), head_sha: sha('1') } as SessionRecord)).not.toBe(prTargetSignature(prSession()));
    // ...and its `pr_draft`: a draft switch alone moves it.
    expect(prTargetSignature({ ...prSession(), pr_draft: true } as SessionRecord)).not.toBe(prTargetSignature({ ...prSession(), pr_draft: false } as SessionRecord));
  });

  it('what a merge read learned differs from the list\'s row by state, draft or head', () => {
    const read = (state: 'open' | 'closed' | 'merged', is_draft: boolean, head: string) => ({ state, is_draft, head_sha: sha(head) });
    const b = branchSession({ number: 5, title: 'T', state: 'open', head_sha: sha('a') });
    expect(mergeReadDiffersFromRow(read('open', false, 'a'), b)).toBe(false);
    expect(mergeReadDiffersFromRow(read('merged', false, 'a'), b)).toBe(true);
    expect(mergeReadDiffersFromRow(read('open', true, 'a'), b)).toBe(true);
    expect(mergeReadDiffersFromRow(read('open', false, 'f'), b)).toBe(true);
    const draft = branchSession({ number: 5, title: 'T', state: 'draft', head_sha: sha('a') });
    expect(mergeReadDiffersFromRow(read('open', true, 'a'), draft)).toBe(false);
    // A pull request session: `pr_state` and `pr_draft` tell a draft, and an unread state is open.
    expect(mergeReadDiffersFromRow(read('open', true, 'd'), prSession('open'))).toBe(true);
    expect(mergeReadDiffersFromRow(read('open', true, 'd'), { ...prSession('open'), pr_draft: true })).toBe(false);
    expect(mergeReadDiffersFromRow(read('open', false, 'd'), { ...prSession('open'), pr_draft: true })).toBe(true);
    expect(mergeReadDiffersFromRow(read('open', false, 'd'), { ...prSession('open'), pr_draft: false })).toBe(false);
    expect(mergeReadDiffersFromRow(read('open', false, 'd'), prSession(null))).toBe(false);
    expect(mergeReadDiffersFromRow(read('merged', false, 'd'), prSession('open'))).toBe(true);
    expect(mergeReadDiffersFromRow(read('open', false, 'e'), prSession('open'))).toBe(true);
  });
});

describe('worktrees being deleted (docs/design.md §59 「削除を裏で進める」)', () => {
  const repo = { id: 1, name: 'serpiff', clone_session_id: null, clone_missing: false, clone_branch: null } as unknown as RepoRecord;
  const session = (id: number, dir: string) =>
    ({ id, repo_id: 1, develop: true, kind: { type: 'local_branch', name: dir }, worktree_path: `/d/${dir}` }) as unknown as SessionRecord;
  const entry = (sessionId: number, chatId: number, removing: boolean) => ({ session_id: sessionId, chat_id: chatId, title: '', claude: 'idle' as const, removing });

  it('marks every row of a worktree whose status says removing, or whose DELETE is in flight', () => {
    const groups = buildDevelopGroups(
      [session(1, 'a'), session(2, 'b'), session(3, 'c')],
      [repo],
      [entry(1, 11, true), entry(1, 12, false), entry(2, 21, false), entry(3, 31, false)],
      undefined,
      new Set([3]),
    );
    expect(groups[0].rows.map((r) => [r.session!.id, r.chatId, r.removing])).toEqual([
      [1, 11, true],
      [1, 12, true],
      [2, 21, false],
      [3, 31, true],
    ]);
  });

  it('the fallback selection skips them, and a remembered one chooses nothing', () => {
    const groups = buildDevelopGroups([session(1, 'a'), session(2, 'b')], [repo], [entry(1, 11, true), entry(2, 21, false)]);
    expect(resolveDevelopSelection(groups, null)).toEqual({ sessionId: 2, chatId: 21 });
    // A remembered one that is being deleted chooses nothing (not the first of another worktree or repository).
    expect(resolveDevelopSelection(groups, 1)).toBeNull();
    const all = buildDevelopGroups([session(1, 'a')], [repo], [entry(1, 11, true)]);
    expect(resolveDevelopSelection(all, null)).toBeNull();
  });
});

describe('worktrees being made (docs/design.md §59 「作成を裏で進める」)', () => {
  const repo = { id: 1, name: 'serpiff', clone_session_id: null, clone_missing: false, clone_branch: 'main' } as unknown as RepoRecord;
  const session = (id: number, dir: string) =>
    ({ id, repo_id: 1, develop: true, kind: { type: 'local_branch', name: dir }, worktree_path: `/d/${dir}` }) as unknown as SessionRecord;
  const creation = (key: string, name: string, repoId = 1) => ({ key, repoId, name, status: 'pending' as const, sessionId: null });

  it('puts a placeholder where the session would be sorted: after the clone row, by name, after an equal name', () => {
    const groups = buildDevelopGroups([session(1, 'a'), session(2, 'c'), session(3, 'b')], [repo], undefined, undefined, undefined, [creation('k1', 'b'), creation('k2', 'bb')]);
    expect(groups[0].rows.map((r) => `${r.name}:${r.session?.id ?? r.creatingKey}`)).toEqual(['main:null', 'a:1', 'b:3', 'b:k1', 'bb:k2', 'c:2']);
  });

  it('a placeholder is a row with no session, not the clone, with nothing to delete, and its own key', () => {
    const groups = buildDevelopGroups([], [repo], undefined, undefined, undefined, [creation('k1', 'new-one')]);
    const row = groups[0].rows[1];
    expect(row).toMatchObject({ session: null, isClone: false, deletable: false, removing: false, creatingKey: 'k1', name: 'new-one', repoId: 1 });
    expect(developRowKey(row)).toBe('creating:k1');
    expect(developRowKey(groups[0].rows[0])).toBe('clone1');
    expect(developRowPr(row)).toBeNull();
  });

  it('only the placeholders of that repository are drawn, and several of one name keep their order', () => {
    const other = { ...repo, id: 2, name: 'other', clone_branch: null } as unknown as RepoRecord;
    const groups = buildDevelopGroups([], [repo, other], undefined, undefined, undefined, [creation('k1', 'x', 2), creation('k2', 'x', 2), creation('k3', 'y', 1)]);
    expect(groups.map((g) => [g.repo.id, g.rows.map((r) => r.creatingKey)])).toEqual([
      [2, ['k1', 'k2']],
      [1, [null, 'k3']],
    ]);
  });

  it('placeholders of one name keep the order they were started in, whatever their keys', () => {
    const groups = buildDevelopGroups([], [repo], undefined, undefined, undefined, [creation('create9', 'x'), creation('create10', 'x')]);
    expect(groups[0].rows.map((r) => r.creatingKey)).toEqual([null, 'create9', 'create10']);
  });

  it('visibleCreating: the pending ones, and a finished one only until its session is in the list', () => {
    const list = [
      creation('p', 'a'),
      { key: 's1', repoId: 1, name: 'b', status: 'success' as const, sessionId: 5 },
      { key: 's2', repoId: 1, name: 'c', status: 'success' as const, sessionId: 6 },
      { key: 'e', repoId: 1, name: 'd', status: 'error' as const, sessionId: null },
    ];
    expect(visibleCreating(list, [session(6, 'c')]).map((c) => c.key)).toEqual(['p', 's1']);
    expect(visibleCreating(list, undefined).map((c) => c.key)).toEqual(['p', 's1', 's2']);
  });
});

describe('waitingChats (Review footer bell chip, docs/design.md §59 「Review のフッターの Develop のベル」)', () => {
  const repos = [aRepo({ id: 1, name: 'serpiff' }), aRepo({ id: 2, name: 'alpha' })];
  const entry = (session_id: number, chat_id: number, claude: DevelopStatusEntry['claude'], title = '', removing = false): DevelopStatusEntry => ({
    session_id,
    chat_id,
    title,
    claude,
    removing,
  });
  const names = (status: DevelopStatusEntry[], sessions: SessionRecord[]) =>
    waitingChats(buildDevelopGroups(sessions, repos, status), 'Untitled').map((w) => `${w.name}:${w.state}`);

  it('puts permission first, then the list order (repository, then name) within a state', () => {
    const sessions = [aWorktree(1, 1, 'b', 'b'), aWorktree(2, 1, 'a', 'a'), aWorktree(3, 2, 'z', 'z'), aWorktree(4, 1, 'c', 'c')];
    const status = [entry(1, 11, 'done'), entry(2, 21, 'done'), entry(3, 31, 'permission'), entry(4, 41, 'permission')];
    expect(names(status, sessions)).toEqual(['z:permission', 'c:permission', 'a:done', 'b:done']);
  });

  it('does not count busy, idle or no process', () => {
    const sessions = [aWorktree(1, 1, 'a', 'a'), aWorktree(2, 1, 'b', 'b'), aWorktree(3, 1, 'c', 'c')];
    expect(names([entry(1, 11, 'busy'), entry(2, 21, 'idle'), entry(3, 31, null)], sessions)).toEqual([]);
  });

  it('leaves out a worktree being deleted and a row with no chat', () => {
    const sessions = [aWorktree(1, 1, 'a', 'a'), aWorktree(2, 1, 'b', 'b')];
    expect(names([entry(1, 11, 'done', '', true), entry(2, 21, 'done')], sessions)).toEqual(['b:done']);
    // A session with no chat saved has `chatId: null`: nothing to open.
    expect(waitingChats(buildDevelopGroups(sessions, repos, undefined), 'Untitled')).toEqual([]);
  });

  it('adds the chat name from 2 chats in a worktree, `untitled` when it has none', () => {
    const sessions = [aWorktree(1, 1, 'a', 'a'), aWorktree(2, 1, 'b', 'b')];
    const status = [entry(1, 11, 'idle', 'First'), entry(1, 12, 'done', ''), entry(1, 13, 'permission', 'Third'), entry(2, 21, 'done', 'Solo')];
    expect(names(status, sessions)).toEqual(['a · Third:permission', 'a · Untitled:done', 'b:done']);
  });

  it('carries the session and chat ids', () => {
    const w = waitingChats(buildDevelopGroups([aWorktree(7, 1, 'a', 'a')], repos, [entry(7, 70, 'done')]), 'Untitled');
    expect(w).toEqual([{ sessionId: 7, chatId: 70, name: 'a', state: 'done' }]);
  });
});

describe('the order of the cards (docs/design.md §59 「カードと並べ替え」)', () => {
  const dirs = (groups: ReturnType<typeof buildDevelopGroups>, i = 0) => groups[i].worktrees.map((w) => w.rows[0].name);

  it('is the name order while nothing has a position', () => {
    const sessions = [aWorktree(1, 1, 'b', 'b'), aWorktree(2, 1, 'a', 'a'), aWorktree(3, 1, 'c', 'c')];
    const groups = buildDevelopGroups(sessions, [aRepo({ id: 1, name: 'zeta' }), aRepo({ id: 2, name: 'alpha' })], undefined);
    expect(dirs(groups)).toEqual(['a', 'b', 'c']);
    expect(groups.map((g) => g.repo.name)).toEqual(['zeta']);
  });

  it('puts the worktrees with a position below those with none, in the position order, and ties by name', () => {
    const sessions = [
      aWorktree(1, 1, 'a', 'a', { develop_position: 1 }),
      aWorktree(2, 1, 'b', 'b', { develop_position: 0 }),
      aWorktree(3, 1, 'z', 'z'),
      aWorktree(4, 1, 'y', 'y'),
      aWorktree(5, 1, 'c', 'c', { develop_position: 1 }),
    ];
    const groups = buildDevelopGroups(sessions, [aRepo({ id: 1 })], undefined);
    expect(dirs(groups)).toEqual(['y', 'z', 'b', 'a', 'c']);
    expect(groups[0].rows.map((r) => r.name)).toEqual(['y', 'z', 'b', 'a', 'c']);
  });

  it('keeps the default-branch row first even when its session has a position, and a non-clone session at the clone path is an ordinary card', () => {
    const repo = aRepo({ id: 1, clone_branch: 'main', clone_session_id: 9 });
    const sessions = [
      aWorktree(1, 1, 'a', 'a', { develop_position: 0 }),
      aWorktree(9, 1, 'clone', 'main', { develop_position: 5 }),
      aWorktree(2, 1, 'clone', 'other'),
    ];
    const groups = buildDevelopGroups(sessions, [repo], undefined);
    expect(groups[0].worktrees.map((w) => [w.sessionId, w.isClone])).toEqual([[9, true], [2, false], [1, false]]);
  });

  it('puts a worktree being made where a worktree with no position would be, by name', () => {
    const sessions = [aWorktree(1, 1, 'a', 'a'), aWorktree(2, 1, 'z', 'z'), aWorktree(3, 1, 'b', 'b', { develop_position: 0 })];
    const creating = [{ key: 'k', repoId: 1, name: 'm', status: 'pending' as const, sessionId: null }];
    const groups = buildDevelopGroups(sessions, [aRepo({ id: 1 })], undefined, undefined, undefined, creating);
    expect(groups[0].worktrees.map((w) => w.creatingKey ?? w.rows[0].name)).toEqual(['a', 'k', 'z', 'b']);
  });

  it('orders the repositories the same way: no position first by name, then by position', () => {
    const repos = [
      aRepo({ id: 1, name: 'm', develop_position: 1 }),
      aRepo({ id: 2, name: 'z' }),
      aRepo({ id: 3, name: 'a', develop_position: 0 }),
      aRepo({ id: 4, name: 'b' }),
      aRepo({ id: 5, name: 'c', develop_position: 1 }),
    ];
    const sessions = [1, 2, 3, 4, 5].map((id) => aWorktree(id, id, `w${id}`, `w${id}`));
    expect(buildDevelopGroups(sessions, repos, undefined).map((g) => g.repo.name)).toEqual(['b', 'z', 'a', 'c', 'm']);
  });

  it('keeps the chats in the order they were made', () => {
    const status: DevelopStatusEntry[] = [
      { session_id: 1, chat_id: 12, title: 'two', claude: null, removing: false },
      { session_id: 1, chat_id: 11, title: 'one', claude: null, removing: false },
    ];
    const groups = buildDevelopGroups([aWorktree(1, 1, 'a', 'a', { develop_position: 0 })], [aRepo({ id: 1 })], status);
    expect(groups[0].worktrees[0].rows.map((r) => r.chatId)).toEqual([11, 12]);
  });

  it('puts the bell in the list order', () => {
    const repos = [aRepo({ id: 1, name: 'a', develop_position: 1 }), aRepo({ id: 2, name: 'b', develop_position: 0 })];
    const sessions = [
      aWorktree(1, 1, 'x', 'x', { develop_position: 1 }),
      aWorktree(2, 1, 'y', 'y', { develop_position: 0 }),
      aWorktree(3, 2, 'z', 'z'),
    ];
    const status: DevelopStatusEntry[] = [1, 2, 3].map((id) => ({ session_id: id, chat_id: id * 10, title: '', claude: 'done', removing: false }));
    const groups = buildDevelopGroups(sessions, repos, status);
    const listed = developRows(groups).map((r) => r.name);
    expect(listed).toEqual(['z', 'y', 'x']);
    expect(waitingChats(groups, 'Untitled').map((w) => w.name)).toEqual(listed);
  });

  it('keeps the worktree cards through withoutSessionlessRows', () => {
    const repo = aRepo({ id: 1, clone_branch: 'main' });
    const groups = withoutSessionlessRows(buildDevelopGroups([aWorktree(1, 1, 'a', 'a')], [repo], undefined));
    expect(groups[0].worktrees.map((w) => w.sessionId)).toEqual([1]);
    expect(groups[0].rows).toHaveLength(1);
  });
});

describe('waitingBots (docs/design.md §76)', () => {
  const bot = (id: number, name: string, claude: BotRecord['claude']) => ({ id, name, claude }) as BotRecord;

  it('lists the bots that need an answer or finished, in the list\'s order; busy, idle and none are not waiting', () => {
    const bots = [bot(1, 'a', 'done'), bot(2, 'b', 'busy'), bot(3, 'c', 'permission'), bot(4, 'd', 'idle'), bot(5, 'e', null)];
    expect(waitingBots(bots)).toEqual([
      { botId: 1, name: 'a', state: 'done' },
      { botId: 3, name: 'c', state: 'permission' },
    ]);
    expect(waitingBots([])).toEqual([]);
  });
});

describe('waitingStandalone (docs/design.md §104)', () => {
  const chat = (id: number, title: string, claude: StandaloneChat['claude']) => ({ id, title, claude }) as StandaloneChat;

  it('lists the chats that need an answer or finished, in the list\'s order, with New chat for an empty name', () => {
    const chats = [chat(1, 'a', 'done'), chat(2, 'b', 'busy'), chat(3, '', 'permission'), chat(4, 'd', 'idle'), chat(5, 'e', null)];
    expect(waitingStandalone(chats, 'New chat')).toEqual([
      { chatId: 1, name: 'a', state: 'done' },
      { chatId: 3, name: 'New chat', state: 'permission' },
    ]);
    expect(waitingStandalone([], 'New chat')).toEqual([]);
  });
});

describe('withoutSessionlessRows (docs/design.md §98)', () => {
  const repoA = aRepo({ id: 1, clone_branch: 'main', clone_session_id: null });
  const repoB = aRepo({ id: 2, name: 'other', path: '/repos/2', clone_branch: 'main', clone_session_id: 20 });
  const sessions = [aWorktree(10, 1, 'fix', 'noi/fix'), aWorktree(20, 2, 'other', 'main', { worktree_path: '/repos/2' })];

  it('drops a default-branch row that has no session, keeps the one that has, and the worktrees', () => {
    const all = buildDevelopGroups(sessions, [repoA, repoB], []);
    expect(developRows(all).filter((r) => r.session === null)).toHaveLength(1);
    const kept = withoutSessionlessRows(all);
    expect(developRows(kept).every((r) => r.session !== null)).toBe(true);
    expect(developRows(kept).map((r) => r.session!.id).sort()).toEqual([10, 20]);
  });

  it('drops a group that is left with nothing, but keeps one being deleted and a placeholder row', () => {
    const empty = buildDevelopGroups([], [repoA], []);
    expect(withoutSessionlessRows(empty)).toEqual([]);
    const deleting = buildDevelopGroups([], [repoA], [], undefined, undefined, undefined, new Set([1]));
    expect(withoutSessionlessRows(deleting)).toHaveLength(1);
    const creating = buildDevelopGroups([], [repoA], [], undefined, undefined, [{ key: 'c', repoId: 1, name: 'new', status: 'pending', sessionId: null }]);
    expect(developRows(withoutSessionlessRows(creating)).map((r) => r.creatingKey)).toEqual(['c']);
  });
});

describe('developRowPr of a branch session by the branch its PR was looked up for (Issue #1512)', () => {
  const stored = { number: 41, title: 'T', state: 'open' as const, head_sha: null };
  const rowFor = (cloneBranch: string, over: Partial<SessionRecord>) => {
    const session = aWorktree(1, 1, 'serpiff', 'noi/x', { branch_pr: stored, ...over });
    return developRows(buildDevelopGroups([session], [aRepo({ path: '/d/serpiff', clone_branch: cloneBranch, clone_session_id: 1 })], undefined))[0]!;
  };

  it('shows it on the session\'s branch when branch_pr_branch is null (a row from before)', () => {
    expect(developRowPr(rowFor('noi/x', { branch_pr_branch: null }))).toEqual(stored);
  });

  it('hides it right after the clone switched branches, while it was looked up for the other one', () => {
    expect(developRowPr(rowFor('main-2', { branch_pr_branch: null }))).toBeNull();
    expect(developRowPr(rowFor('noi/y', { branch_pr_branch: 'noi/x' }))).toBeNull();
  });

  it('compares with branch_pr_branch, not with the session\'s branch', () => {
    // On the session's own branch, but the saved PR was looked up for another one.
    expect(developRowPr(rowFor('noi/x', { branch_pr_branch: 'noi/y' }))).toBeNull();
  });

  it('shows it again once it was looked up on the branch the clone is on', () => {
    expect(developRowPr(rowFor('noi/y', { branch_pr_branch: 'noi/y' }))).toEqual(stored);
  });

  it('a worktree row (its branch is the session\'s) is not affected', () => {
    const [row] = developRows(buildDevelopGroups([aWorktree(1, 1, 'wt', 'noi/x', { branch_pr: stored })], [aRepo({})], undefined));
    expect(developRowPr(row!)).toEqual(stored);
  });
});

describe('a repository being deleted (docs/design.md §59 「リポジトリの見出し」)', () => {
  it('marks the rows of rows and worktrees alike, and the two stay the same rows', () => {
    const creating = [{ key: 'k', repoId: 1, name: 'm', status: 'pending' as const, sessionId: null }];
    const groups = buildDevelopGroups(
      [aWorktree(1, 1, 'a', 'a'), aWorktree(2, 1, 'b', 'b')],
      [aRepo({ id: 1 })],
      undefined,
      undefined,
      undefined,
      creating,
      new Set([1]),
    );
    const g = groups[0];
    expect(g.deleting).toBe(true);
    expect(g.rows).toEqual(g.worktrees.flatMap((w) => w.rows));
    const real = g.rows.filter((r) => r.creatingKey === null);
    expect(real).toHaveLength(2);
    expect(real.every((r) => r.repoDeleting === true)).toBe(true);
    expect(g.rows.find((r) => r.creatingKey !== null)!.repoDeleting).toBeUndefined();
  });
});
