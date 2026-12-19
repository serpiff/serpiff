// The Develop mode's worktree list (docs/design.md §59 「画面」): which sessions are in it, how
// they are grouped and ordered, and what mark each row gets. Pure, so it is tested without React.

import type { BotRecord, BranchPr, DevelopClaudeState, DevelopStatusEntry, PrState, RepoRecord, SessionRecord, StandaloneChat } from '../api/types';
import { pullRequestSessionState } from './prActions';
import type { RepoLabel } from './repoLabels';

/** One row of the Develop list: a worktree, or the default-branch row of a repository (its clone). */
export interface DevelopRow {
  /** `null` for the default-branch row that has no session yet (it is made when the row is chosen). */
  session: SessionRecord | null;
  repoId: number;
  /** The worktree's directory name; for the default-branch row, the branch the clone has checked out
   * (docs/design.md §59 「既定ブランチの行」). */
  name: string;
  /** The worktree's path (the repository's path, for the default-branch row with no session). */
  path: string;
  /** The branch (or `#N` for a pull request session that was adopted). */
  branch: string;
  /** What its `claude` is doing; `null` without a process (or before the status arrived). */
  claude: DevelopClaudeState;
  /** The chat this row is (`claude_chats.id`, docs/design.md §59 「1 つのワークツリーで複数のセッション」); `null` for a
   * session with no chat saved yet (it is one row, connected without `chat`) and for the clone's row with no session. */
  chatId: number | null;
  /** The chat's name (`''`: not named yet). */
  title: string;
  /** How many rows this worktree has: from 2 the second line is the chat's name, not the branch. */
  chatCount: number;
  /** The first row of its worktree (the first chat made): only it has the worktree's name on its first line and the add-session button
   * (docs/design.md §59 「1 つのワークツリーで複数のセッション」). */
  isFirst: boolean;
  /** The row of the repository's own clone (docs/design.md §59 「既定ブランチの行」). */
  isClone: boolean;
  /** The list offers Delete: only on the worktree's first row (docs/design.md §59 「1 つのワークツリーで複数のセッション」), and not on the clone's, unless the clone is gone (then its session can be removed). */
  deletable: boolean;
  /** The worktree is being deleted (the status says `removing`, or this window's DELETE is in flight; docs/design.md §59
   * 「削除を裏で進める」): the row is dimmed, cannot be chosen and has no menu. Every row of the worktree. */
  removing: boolean;
  /** The row's repository is being deleted (its DELETE is in flight, §59 「リポジトリの見出し」): dimmed, cannot be chosen and has no menu like a `removing` row,
   * but the row that is open stays open (§1「削除中の表示」: the open session is not closed), and it is not a default for the choice. */
  repoDeleting?: boolean;
  /** The creation this row stands for (docs/design.md §59 「作成を裏で進める」): a placeholder row of a worktree being made,
   * which has no session yet. `null` for every real row. */
  creatingKey: string | null;
}

/** A creation this window has started (`useCreatingDevelops`). */
export interface CreatingDevelop {
  key: string;
  repoId: number;
  /** The worktree's `Name`. */
  name: string;
  status: 'idle' | 'pending' | 'success' | 'error' | 'paused';
  /** The created session (`success` only). */
  sessionId: number | null;
}

/** The creations whose placeholder row is drawn: the pending ones, and a finished one until its session is in `sessions`
 * (so the placeholder goes exactly when the real row comes). */
export function visibleCreating(creations: readonly CreatingDevelop[], sessions: readonly SessionRecord[] | undefined): CreatingDevelop[] {
  return creations.filter(
    (c) => c.status === 'pending' || (c.status === 'success' && c.sessionId !== null && !(sessions ?? []).some((s) => s.id === c.sessionId)),
  );
}

/** A row that has a session (the ones the list can delete, and the chat can open). */
export type DevelopSessionRow = DevelopRow & { session: SessionRecord };

/** The key of a row for lists. */
export function developRowKey(row: DevelopRow): string {
  if (row.creatingKey !== null) return `creating:${row.creatingKey}`;
  return row.session === null ? `clone${row.repoId}` : row.chatId === null ? `s${row.session.id}` : `s${row.session.id}c${row.chatId}`;
}

/**
 * The second line of a row: the branch, or from 2 chats in the worktree the chat's name (the branch is in the row's
 * `title`). The default-branch row's name is the branch, so with fewer than 2 chats its second line is the clone's directory name.
 */
export function developRowSubtitle(row: DevelopRow, untitled: string): string {
  if (row.chatCount >= 2) return row.title.trim() === '' ? untitled : row.title;
  return row.isClone ? worktreeDirName(row.path) : row.branch;
}

/**
 * The PR badge of a row (docs/design.md §59 「ブランチの PR の印」), or `null` for none. A row with no session
 * has none. An adopted pull request's session is its own PR: the badge comes from its number, title and
 * saved `pr_state` and `pr_draft` (an open one that is a draft is `draft`; not read yet is open). A branch's: the session's `branch_pr`,
 * except while the row's branch is not the one it was looked up for (`branch_pr_branch`, the session's branch when null): a clone
 * that has switched branches shows nothing until the lookup on the new branch lands. The same for a clone's session that was promoted
 * to a pull request: its badge shows only while the clone is on the PR's head branch (`head_label`; a fork's
 * `owner:branch` never matches, so it is not shown).
 */
export function developRowPr(row: DevelopRow): BranchPr | null {
  const session = row.session;
  if (session === null) return null;
  if (session.kind.type === 'pull_request') {
    if (row.isClone && row.branch !== session.head_label) return null;
    const state = pullRequestSessionState(session);
    return { number: session.kind.number, title: session.title ?? '', state: state ?? 'open', head_sha: null };
  }
  // The PR was looked up for `branch_pr_branch` (null: the session's branch); right after the clone switched branches it is not the row's.
  if (row.branch !== (session.branch_pr_branch ?? session.kind.name)) return null;
  return session.branch_pr ?? null;
}

/** What a session says about its pull request: a `pull_request` session's own, a branch session's `branch_pr`. */
type PrSession = Pick<SessionRecord, 'kind' | 'head_sha' | 'branch_pr'>;

/**
 * The pull request a session's PR-side routes work on (docs/design.md §68 「PR の対象の解決」): a
 * `pull_request` session is its own; a branch session has one once its `branch_pr` is known with a head
 * (a row saved before the head was recorded has none, as the server answers 404 for it). `null` for none.
 */
export function sessionPrTarget(session: PrSession): { number: number; headSha: string } | null {
  if (session.kind.type === 'pull_request') return { number: session.kind.number, headSha: session.head_sha };
  const pr = session.branch_pr;
  return pr !== null && pr.head_sha !== null ? { number: pr.number, headSha: pr.head_sha } : null;
}

/** Whether the Develop screen draws the PR rail for this row (§68 「出すとき」): its pull request is one the row shows and the routes can work on. */
export function developRowHasPrTarget(row: DevelopRow): boolean {
  return row.session !== null && developRowPr(row) !== null && sessionPrTarget(row.session) !== null;
}

/** The pull request's state as the header's Merge / Merged / Closed button reads it: a draft is `Merge` like an open one. */
export function developPrHeaderState(pr: BranchPr): 'open' | 'closed' | 'merged' {
  return pr.state === 'draft' ? 'open' : pr.state;
}

/** What the 30-second session list says about the pull request (head and state): when it changes, the open panels read again (§68 「取り直し」). */
export function prTargetSignature(session: PrSession & Pick<SessionRecord, 'pr_state' | 'pr_draft'>): string {
  if (session.kind.type === 'pull_request') return `${session.head_sha}:${session.pr_state ?? ''}:${session.pr_draft ?? ''}`;
  return `${session.branch_pr?.head_sha ?? ''}:${session.branch_pr?.state ?? ''}`;
}

/**
 * Whether what `GET merge` just read (state, draft, head) differs from the session list's row (§68 「取り直し」): the dialog
 * learned something the header and the rail have not (Claude merged with `gh`, a push moved the head), so the list is read
 * again. A branch session compares with `branch_pr`; a `pull_request` session with `pr_state` and `pr_draft` (an unread one is
 * open) and its `head_sha`.
 */
export function mergeReadDiffersFromRow(info: { state: PrState; is_draft: boolean; head_sha: string }, session: PrSession & Pick<SessionRecord, 'pr_state' | 'pr_draft'>): boolean {
  const state = info.state === 'open' && info.is_draft ? 'draft' : info.state;
  if (session.kind.type === 'pull_request') return info.head_sha !== session.head_sha || state !== (pullRequestSessionState(session) ?? 'open');
  const pr = session.branch_pr;
  if (pr === null) return false;
  return info.head_sha !== pr.head_sha || state !== pr.state;
}

/** `https://github.com/{owner}/{name}/pull/{N}`: where the header's PR badge goes. */
export function branchPrUrl(owner: string, name: string, number: number): string {
  return `https://github.com/${owner}/${name}/pull/${number}`;
}

/** Whether the row is an adopted pull request (its branch column is the badge itself, `#N`). */
export function developRowIsPullRequest(row: DevelopRow): boolean {
  return row.session?.kind.type === 'pull_request';
}

/** A row's `title` attribute: the worktree's path, with the branch when the second line is a chat's name. */
export function developRowTitle(row: DevelopRow): string {
  return row.chatCount >= 2 ? `${row.branch} — ${row.path}` : row.path;
}

const NO_IDS: ReadonlySet<number> = new Set();

/** The rows of one repository, under one heading. */
export interface DevelopGroup {
  repo: RepoRecord;
  /** The heading: the repository's name, with the tail of its path when another repository has the same `owner/name`. */
  heading: string;
  rows: DevelopRow[];
  /** `rows` as the worktree cards (§59 「カードと並べ替え」): one per worktree, in the order they are drawn, the default-branch row first. `rows` is these, flat. */
  worktrees: DevelopWorktree[];
  /** The repository's DELETE is in flight (§59 「リポジトリの見出し」): its rows are `repoDeleting`, and the heading shows `Deleting…`. */
  deleting?: boolean;
}

/** One worktree card of the Develop list (docs/design.md §59 「カードと並べ替え」): all the rows (chats) of a worktree. */
export interface DevelopWorktree {
  repoId: number;
  /** The worktree card's `develop_position` (`null`: none, and for a worktree being made and the default-branch row). */
  position: number | null;
  /** `null` for a worktree being made and for the default-branch row that has no session yet. */
  sessionId: number | null;
  /** The default-branch row: pinned first, and not reordered. */
  isClone: boolean;
  /** A worktree being made (its placeholder row). */
  creatingKey: string | null;
  rows: DevelopRow[];
}

/** The last segment of a path (either separator), ignoring a trailing one. */
export function worktreeDirName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  const i = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return i < 0 ? trimmed : trimmed.slice(i + 1);
}

function branchOf(session: SessionRecord): string {
  return session.kind.type === 'local_branch' ? session.kind.name : `#${session.kind.number}`;
}

function compare(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * The Develop list's rows, grouped by repository (docs/design.md §59). The repositories are ordered as the worktrees are below
 * (「カードと並べ替え」): those with no `develop_position` first, by name, then those with one, in its order.
 * In each group the repository's own clone comes first (「既定ブランチの行」): its session when there is
 * one (`clone_session_id`, so it is not shown twice, and it stays while the clone is detached or gone),
 * else a row with no session yet, with the branch the clone has checked out (`clone_branch`); none
 * when the clone is missing or detached. The other rows are the sessions with `develop` set: those with no `develop_position` (and the worktrees being made) first, by worktree name, then those with one, in its order. A repository
 * with no row has no group; a session whose repository is not in `repos` yet is left out.
 */
export function buildDevelopGroups(
  sessions: readonly SessionRecord[],
  repos: readonly RepoRecord[],
  status: readonly DevelopStatusEntry[] | undefined,
  labels?: ReadonlyMap<number, RepoLabel>,
  deletingIds: ReadonlySet<number> = NO_IDS,
  creating: readonly CreatingDevelop[] = [],
  deletingRepoIds: ReadonlySet<number> = NO_IDS,
): DevelopGroup[] {
  const chatsBySession = new Map<number, DevelopStatusEntry[]>();
  for (const entry of status ?? []) {
    const list = chatsBySession.get(entry.session_id);
    if (list === undefined) chatsBySession.set(entry.session_id, [entry]);
    else list.push(entry);
  }
  for (const list of chatsBySession.values()) list.sort((a, b) => a.chat_id - b.chat_id);
  const result: DevelopGroup[] = [];
  for (const repo of repos) {
    // One entry per worktree: the rows of its chats in the chats' order (a session with no chat saved is one row).
    const entries: DevelopRow[][] = [];
    let cloneEntry = null as DevelopRow[] | null;
    for (const session of sessions) {
      if (!session.develop || session.repo_id !== repo.id) continue;
      // The server says which session is the clone's (it compares paths the way adoption does).
      const isClone = session.id === repo.clone_session_id;
      const chats = chatsBySession.get(session.id) ?? [];
      // The clone may have moved to another branch since the session was made.
      const branch = isClone && repo.clone_branch !== null ? repo.clone_branch : branchOf(session);
      const base: DevelopRow = {
        session,
        repoId: repo.id,
        // The default-branch row is named by its branch (its second line is the directory name).
        name: isClone ? branch : worktreeDirName(session.worktree_path),
        path: session.worktree_path,
        branch,
        claude: null,
        chatId: null,
        title: '',
        chatCount: Math.max(chats.length, 1),
        isFirst: true,
        isClone,
        // A clone that is gone can no longer be opened: its session can be deleted (it is External).
        deletable: !isClone || repo.clone_missing,
        removing: deletingIds.has(session.id) || chats.some((c) => c.removing),
        creatingKey: null,
      };
      const worktreeRows =
        chats.length === 0 ? [base] : chats.map((c, i) => ({ ...base, isFirst: i === 0, deletable: i === 0 && base.deletable, claude: c.claude, chatId: c.chat_id, title: c.title }));
      if (isClone) cloneEntry = worktreeRows;
      else entries.push(worktreeRows);
    }
    // A worktree being made is where its session will be sorted (by name; after a worktree of the same name, as a newer session is; placeholders of one name in the order they were started).
    for (const c of creating) {
      if (c.repoId !== repo.id) continue;
      entries.push([{
        session: null,
        repoId: repo.id,
        name: c.name,
        path: '',
        branch: '',
        claude: null,
        chatId: null,
        title: '',
        chatCount: 1,
        isFirst: true,
        isClone: false,
        deletable: false,
        removing: false,
        creatingKey: c.key,
      }]);
    }
    const order = (row: DevelopRow) => row.session?.id ?? Number.MAX_SAFE_INTEGER;
    const toWorktree = (list: DevelopRow[], isClone: boolean): DevelopWorktree => ({
      repoId: repo.id,
      position: isClone ? null : (list[0].session?.develop_position ?? null),
      sessionId: list[0].session?.id ?? null,
      isClone,
      creatingKey: list[0].creatingKey,
      rows: list,
    });
    const byName = (a: DevelopWorktree, b: DevelopWorktree) => compare(a.rows[0].name, b.rows[0].name) || order(a.rows[0]) - order(b.rows[0]);
    // §59 「カードと並べ替え」: the worktrees with no position (and the ones being made) are above, by name; the ones with a position follow, in its order.
    const worktrees: DevelopWorktree[] = entries
      .map((e) => toWorktree(e, false))
      .sort((a, b) => {
        if (a.position === null || b.position === null) return a.position === b.position ? byName(a, b) : a.position === null ? -1 : 1;
        return a.position - b.position || byName(a, b);
      });
    let cloneRows: DevelopRow[] = cloneEntry ?? [];
    if (cloneRows.length === 0 && !repo.clone_missing && repo.clone_branch !== null) {
      cloneRows = [{
        session: null,
        repoId: repo.id,
        name: repo.clone_branch,
        path: repo.path,
        branch: repo.clone_branch,
        claude: null,
        chatId: null,
        title: '',
        chatCount: 1,
        isFirst: true,
        isClone: true,
        deletable: false,
        removing: false,
        creatingKey: null,
      }];
    }
    if (cloneRows.length > 0) worktrees.unshift(toWorktree(cloneRows, true));
    if (worktrees.length === 0) continue;
    const suffix = labels?.get(repo.id)?.suffix ?? null;
    // A repository being deleted (§59 「リポジトリの見出し」): every row of it counts as being deleted (dimmed, cannot be chosen, no menu).
    const deleting = deletingRepoIds.has(repo.id);
    // A placeholder row of a worktree being made is left as it is: it has no session and is only a mark that something is being made, so it is not dimmed by this.
    const marked = deleting ? worktrees.map((w) => ({ ...w, rows: w.rows.map((r) => (r.creatingKey === null ? { ...r, repoDeleting: true } : r)) })) : worktrees;
    result.push({
      repo,
      heading: suffix === null ? repo.name : `${repo.name} · ${suffix}`,
      rows: marked.flatMap((w) => w.rows),
      worktrees: marked,
      deleting,
    });
  }
  // The repositories with no position first, by name; then the ones with a position, in its order (§59 「カードと並べ替え」).
  const byName = (a: DevelopGroup, b: DevelopGroup) => compare(a.repo.name, b.repo.name) || compare(a.heading, b.heading) || a.repo.id - b.repo.id;
  return result.sort((a, b) => {
    const pa = a.repo.develop_position;
    const pb = b.repo.develop_position;
    if (pa === null || pb === null) return pa === pb ? byName(a, b) : pa === null ? -1 : 1;
    return pa - pb || byName(a, b);
  });
}

/** Every row of `groups`, in the order they are drawn. */
export function developRows(groups: readonly DevelopGroup[]): DevelopRow[] {
  return groups.flatMap((g) => g.rows);
}

/** The groups without the rows that have no session yet (the repository's default-branch row before it was ever chosen, docs/design.md §59), and without the
 * groups that leave empty: choosing such a row makes the session (`POST /api/repos/{id}/develop`), which the outward listener does not serve (§98). A row being made
 * (`creatingKey`) is kept. A group being deleted keeps its heading. */
export function withoutSessionlessRows(groups: readonly DevelopGroup[]): DevelopGroup[] {
  return groups
    .map((g) => {
      const worktrees = g.worktrees
        .map((w) => ({ ...w, rows: w.rows.filter((r) => r.session !== null || r.creatingKey !== null) }))
        .filter((w) => w.rows.length > 0);
      return { ...g, worktrees, rows: worktrees.flatMap((w) => w.rows) };
    })
    .filter((g) => g.rows.length > 0 || g.deleting === true);
}

/** The rows that have a session. */
export function developSessionRows(groups: readonly DevelopGroup[]): DevelopSessionRow[] {
  return developRows(groups).filter((r): r is DevelopSessionRow => r.session !== null);
}

/** The row the Develop screen shows: a worktree and the chat of it (`null`: a session with no chat saved). */
export interface DevelopSelection {
  sessionId: number;
  chatId: number | null;
}

/**
 * The row the Develop screen shows (docs/design.md §59 「1 つのワークツリーで複数のセッション」): the remembered
 * chat while it is still in the list; else the first chat of the remembered worktree; else the first row that
 * has a session (a default-branch row without one is not opened by itself: its session is made when it is
 * chosen); else `null`.
 */
export function resolveDevelopSelection(
  groups: readonly DevelopGroup[],
  remembered: number | null,
  rememberedChat: number | null = null,
): DevelopSelection | null {
  // A worktree being deleted is not chosen by default (the fallback), and a remembered one that is being deleted chooses
  // nothing (the screen waits for the deletion to end; the repository's clone is chosen apart from this).
  const all = developSessionRows(groups);
  const rows = all.filter((r) => !r.removing && !r.repoDeleting);
  const ofSession = all.filter((r) => r.session.id === remembered);
  if (ofSession.some((r) => r.removing)) return null;
  const row = ofSession.find((r) => r.chatId !== null && r.chatId === rememberedChat) ?? ofSession[0] ?? rows[0];
  return row === undefined ? null : { sessionId: row.session.id, chatId: row.chatId };
}

/** The mark left of a worktree row: a dot for `permission` / `busy` (it pulses), a bell for `done`
 * (finished, not seen yet; docs/design.md §59). Nothing for `idle` and unknown. */
export function developMark(claude: DevelopClaudeState): 'permission' | 'busy' | 'done' | null {
  return claude === 'permission' || claude === 'busy' || claude === 'done' ? claude : null;
}

/** A Develop chat that waits for the reader (Review footer's bell chip, docs/design.md §59 「Review のフッターの Develop のベル」). */
export interface WaitingChat {
  sessionId: number;
  chatId: number;
  /** The Develop list's name for the worktree, with ` · <chat name>` from 2 chats in it. */
  name: string;
  state: 'permission' | 'done';
}

/** A bot whose chat waits for the reader (the same bell chip, docs/design.md §76). */
export interface WaitingBot {
  botId: number;
  name: string;
  /** What the bot's avatar is drawn from (docs/design.md §88). */
  icon: string | null;
  color: string | null;
  avatar: string | null;
  state: 'permission' | 'done';
}

/** A standalone chat whose conversation waits for the reader (the same bell chip, docs/design.md §104). */
export interface WaitingStandalone {
  chatId: number;
  /** The chat's name as the list shows it (`untitled` while it has none). */
  name: string;
  state: 'permission' | 'done';
}

/** The standalone chats whose `claude` is `permission` or `done`, in the list's order. */
export function waitingStandalone(chats: readonly StandaloneChat[], untitled: string): WaitingStandalone[] {
  const waiting: WaitingStandalone[] = [];
  for (const chat of chats) {
    if (chat.claude === 'permission' || chat.claude === 'done') waiting.push({ chatId: chat.id, name: chat.title.trim() === '' ? untitled : chat.title, state: chat.claude });
  }
  return waiting;
}

/** The bots whose `claude` is `permission` or `done`, in the list's order. */
export function waitingBots(bots: readonly BotRecord[]): WaitingBot[] {
  const waiting: WaitingBot[] = [];
  for (const bot of bots) {
    if (bot.claude === 'permission' || bot.claude === 'done') waiting.push({ botId: bot.id, name: bot.name, icon: bot.icon, color: bot.color, avatar: bot.avatar, state: bot.claude });
  }
  return waiting;
}

/**
 * The chats whose `claude` is `permission` or `done` (a worktree being deleted is left out: it cannot be opened), as the
 * Develop list names and orders them (repositories and worktrees as 「カードと並べ替え」 orders them), permission first. `untitled` stands for a chat with no name yet.
 */
export function waitingChats(groups: readonly DevelopGroup[], untitled: string): WaitingChat[] {
  const waiting: WaitingChat[] = [];
  for (const row of developSessionRows(groups)) {
    if (row.removing || row.repoDeleting || row.chatId === null || (row.claude !== 'permission' && row.claude !== 'done')) continue;
    const chat = row.title.trim() === '' ? untitled : row.title;
    waiting.push({ sessionId: row.session.id, chatId: row.chatId, name: row.chatCount >= 2 ? `${row.name} · ${chat}` : row.name, state: row.claude });
  }
  // `sort` is stable: the list's order holds within each state.
  return waiting.sort((a, b) => Number(b.state === 'permission') - Number(a.state === 'permission'));
}

/**
 * `Branch` → the default `Name` of the New worktree dialog (docs/design.md §59 「作成」): the whole
 * branch with each run of characters outside `[A-Za-z0-9._-]`, `/` included, replaced with one `-`
 * (`noi/fix-login` → `noi-fix-login`), what does not start with a letter or digit dropped from the
 * front, and a `-` so made at the end dropped.
 */
export function nameFromBranch(branch: string): string {
  return branch
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/-+$/, '');
}

/** The path line under the dialog's fields: where the worktree will be made. */
export function developPathPreview(dirDisplay: string | undefined, name: string): string | null {
  if (dirDisplay === undefined) return null;
  const trimmedDir = dirDisplay.replace(/\/+$/, '');
  return `${trimmedDir}/${name.trim()}`;
}

/** `[A-Za-z0-9._-]+`, starting with a letter or digit (docs/design.md §59 「作成」). */
export function isValidDevelopName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
}

/** The New worktree dialog's `Branch` / `Name` pair: `Name` follows `Branch` until it is changed by hand. */
export interface BranchName {
  branch: string;
  name: string;
  /** `Name` was typed in by hand: it no longer follows `Branch`. */
  nameEdited: boolean;
}

export const INITIAL_BRANCH_NAME: BranchName = { branch: '', name: '', nameEdited: false };

/** Typing in `Branch`: `Name` goes along while it has not been edited (docs/design.md §59 「作成」). */
export function typeBranch(state: BranchName, branch: string): BranchName {
  return state.nameEdited ? { ...state, branch } : { ...state, branch, name: nameFromBranch(branch) };
}

/** Typing in `Name`: it stops following `Branch` for good. */
export function typeName(state: BranchName, name: string): BranchName {
  return { ...state, name, nameEdited: true };
}

/** What a folded repository's heading says about its rows' Claudes (§59 「リポジトリごとに畳む」): the strongest mark and how many rows have each. */
export interface GroupMarks {
  /** Permission > done > busy; `null` when no row has a mark. */
  strongest: 'permission' | 'done' | 'busy' | null;
  counts: { permission: number; done: number; busy: number };
}

export function groupMarks(rows: readonly DevelopRow[]): GroupMarks {
  return claudeMarks(rows.map((row) => row.claude));
}

/** `groupMarks` of bare Claude states: a folded Chats / Bots section's heading (§59 「区画ごとに畳む」). */
export function claudeMarks(claudes: readonly DevelopClaudeState[]): GroupMarks {
  const counts = { permission: 0, done: 0, busy: 0 };
  for (const claude of claudes) {
    const mark = developMark(claude);
    if (mark !== null) counts[mark] += 1;
  }
  const strongest = counts.permission > 0 ? 'permission' : counts.done > 0 ? 'done' : counts.busy > 0 ? 'busy' : null;
  return { strongest, counts };
}

/** The worktrees of a repository's rows: each worktree's first row (a worktree's 2nd chat on is a row too, §59 「1 つのワークツリーで複数のセッション」). */
export function groupWorktreeCount(rows: readonly DevelopRow[]): number {
  return rows.filter((row) => row.isFirst).length;
}
