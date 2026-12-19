import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { expect, fn, userEvent, within } from 'storybook/test';

import { OTHER_REPO, REPO } from '../../../.storybook/fixtures';
import type { BotRecord, DevelopStatusEntry, SessionRecord, StandaloneChat } from '../../api/types';
import { buildDevelopGroups } from '../../lib/develop';
import type { DevelopSection } from '../../lib/collapsedSections';
import { withPositions } from '../../lib/developOrder';
import { DevelopList } from './DevelopList';

// docs/design.md §59 「画面」.
const worktree = (id: number, repoId: number, dir: string, branch: string, over: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  develop_position: null,
  repo_id: repoId,
  kind: { type: 'local_branch', name: branch },
  title: null,
  base_ref: 'origin/main',
  head_sha: '3f9a1c2d5e7b8a90c1d2e3f40516273849a0b1c2',
  head_unborn: false,
  merge_base_sha: '9c8b7a6f5e4d3c2b1a0f9e8d7c6b5a49382716f5',
  worktree_path: `/Users/me/serpiff/workspaces/${dir}`,
  worktree_mode: 'develop',
  develop: true,
  branch_pr: null,
  branch_pr_branch: null,
  develop_owns_branch: true,
  created_at: '2026-11-10T08:00:00Z',
  updated_at: '2026-11-12T06:30:00Z',
  last_opened_at: '2026-11-12T06:30:00Z',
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
  ...over,
});

const SESSIONS = [
  worktree(1, 1, 'serpiff/fix-login', 'noi/fix-login'),
  worktree(2, 1, 'serpiff/i55-callers', 'noi/i55-callers'),
  worktree(3, 1, 'serpiff/a-very-long-worktree-name-that-has-to-be-cut', 'noi/a-very-long-branch-name-that-has-to-be-cut-too'),
  worktree(4, 2, 'orca/demo-x', 'demo-x', { worktree_mode: 'external' }),
];

const STATUS: DevelopStatusEntry[] = [
  { session_id: 1, chat_id: 11, title: 'Fix the login redirect', claude: 'busy', removing: false },
  { session_id: 1, chat_id: 12, title: '', claude: 'permission', removing: false },
  { session_id: 2, chat_id: 21, title: '', claude: 'permission', removing: false },
  { session_id: 3, chat_id: 31, title: '', claude: 'idle', removing: false },
  { session_id: 4, chat_id: 41, title: '', claude: 'done', removing: false },
];

// docs/design.md §76.
const bot = (id: number, name: string, claude: BotRecord['claude'], title = ''): BotRecord => ({
  id,
  name,
  folder: name,
  display: `~/serpiff/bots/${name}`,
  created_at: '2026-11-25T09:00:00Z',
  chat_id: id * 10,
  title,
  claude,
  schedule_alert: false,
  schedules: 0,
  icon: null,
  color: null,
  avatar: null,
});
const BOTS = [
  { ...bot(1, 'pr-watch', 'busy', 'Check the open PRs'), icon: 'watcher', color: 'blue' },
  { ...bot(2, 'release', 'done'), icon: 'messenger', color: 'green' },
  { ...bot(3, 'triage', 'permission', 'Sort the new issues'), icon: 'cat', color: 'pink' },
  bot(4, 'notes', null),
];
const botHandlers = { onSelect: fn(), onNew: fn(), onSchedules: fn(), onGithub: fn(), onLookAround: fn(), onMemory: fn(), onEdit: fn(), onOpenFolder: fn(), onNewChat: fn(), onDelete: fn() };

// docs/design.md §104: the chats come in the server's order (the last to talk first); one with no name yet says `New chat`.
const chat = (id: number, title: string, claude: StandaloneChat['claude']): StandaloneChat => ({ id, title, claude, last_active_at: '2026-12-13T09:00:00Z', created_at: '2026-12-13T08:00:00Z' });
const CHATS = [chat(1, 'Compare the weather APIs', 'busy'), chat(2, 'A regex question', 'permission'), chat(3, 'Packing list for the trip', 'done'), chat(4, '', null)];
const chatHandlers = { onSelect: fn(), onNew: fn(), onRename: fn(), onOpenFolder: fn(), onDelete: fn() };

const meta = {
  title: 'Develop/DevelopList',
  component: DevelopList,
  args: {
    groups: buildDevelopGroups(SESSIONS, [REPO, OTHER_REPO], STATUS),
    selectedId: 1,
    selectedChatId: 11,
    onSelect: fn(),
    onNew: fn(),
    onNewIn: fn(),
    onDelete: fn(),
    onDeleteRepo: fn(),
    onAddChat: fn(),
    onCloseChat: fn(),
  },
  decorators: [
    (Story) => (
      <div style={{ width: 260, height: 360, border: '1px solid var(--border)', color: 'var(--text)', fontFamily: 'var(--font-sans)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof DevelopList>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Grouped by repository, ordered by name; a worktree with 2 chats or more (fix-login) has a row per chat, the chat's name on the second line of its first row (the next rows show the chat's name alone), and only the first row has the add-session button; each repository's own clone (its default branch) is the first row, with no menu. The mark left of a row is Claude's state (busy is a pulsing dot; permission is a warning-colour dot; done is a warning-colour bell). */
export const Default: Story = {};

/** No worktrees yet: the default-branch rows are there (docs/design.md §59), and nothing is chosen. */
export const OnlyDefaultBranchRows: Story = {
  args: { groups: buildDevelopGroups([], [REPO, OTHER_REPO], []), selectedId: null },
};

// docs/design.md §59 「カードと並べ替え」: the cards in a stored order (a position puts a worktree below the ones with none).
export const Reordered: Story = {
  args: {
    groups: buildDevelopGroups(
      [
        worktree(1, 1, 'serpiff/fix-login', 'noi/fix-login', { develop_position: 1 }),
        worktree(2, 1, 'serpiff/i55-callers', 'noi/i55-callers', { develop_position: 0 }),
        worktree(3, 1, 'serpiff/new-one', 'noi/new-one'),
        worktree(4, 2, 'orca/demo-x', 'demo-x', { worktree_mode: 'external' }),
      ],
      [REPO, { ...OTHER_REPO, develop_position: 0 }],
      STATUS,
    ),
  },
};

/** The list that keeps what is reordered (as the screen does with the cache), so the cards can be dragged here: press a repository's heading or a worktree's rows, move 4px or more, and let go at the drop line; Esc undoes it. ⌥↑ / ⌥↓ move the card of the focused row (or of the focused heading's toggle). */
function ReorderableList(args: ComponentProps<typeof DevelopList>) {
  const [repos, setRepos] = useState([REPO, OTHER_REPO]);
  const [sessions, setSessions] = useState(SESSIONS);
  return (
    <DevelopList
      {...args}
      groups={buildDevelopGroups(sessions, repos, STATUS)}
      onReorder={(change) => {
        args.onReorder?.(change);
        if ('repoIds' in change) setRepos((list) => withPositions(list, change.repoIds));
        else setSessions((list) => withPositions(list, change.sessionIds));
      }}
    />
  );
}

export const Reorderable: Story = {
  args: { onReorder: fn() },
  render: (args) => <ReorderableList {...args} />,
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const names = () => [...canvasElement.querySelectorAll('[data-worktree-card] [data-row-key]')].map((b) => b.getAttribute('data-row-key'));
    const before = names();
    await userEvent.click(canvas.getByRole('button', { name: /i55-callers/ }));
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}');
    await expect(args.onReorder).toHaveBeenCalledTimes(1);
    await expect(names()).not.toEqual(before);
    await expect(canvas.getByRole('status')).toHaveTextContent(/^Moved to 2 of 3$/);
  },
};

/** Chats, Bots and Worktrees folded or open from their headings (docs/design.md §59 「区画ごとに畳む」): folded, a section's rows are hidden, its heading says `(N)` and shows the strongest mark of its rows left of the `+`; the Chats and Bots cap is lifted while Worktrees is folded. */
function FoldableList(args: ComponentProps<typeof DevelopList>) {
  const [folded, setFolded] = useState<ReadonlySet<DevelopSection>>(args.collapsedSections ?? new Set());
  return (
    <DevelopList
      {...args}
      collapsedSections={folded}
      onToggleSection={(section) =>
        setFolded((prev) => {
          const next = new Set(prev);
          if (!next.delete(section)) next.add(section);
          return next;
        })
      }
    />
  );
}

const SECTIONS_ARGS = { standalone: { chats: CHATS, selectedChatId: null, ...chatHandlers }, bots: { bots: BOTS, selectedBotId: null, ...botHandlers } };

/** Every section open: the headings have the chevron only. Click a heading to fold it. */
export const SectionsOpen: Story = {
  args: { ...SECTIONS_ARGS },
  render: (args) => <FoldableList {...args} />,
};

/** Chats folded: `(4)` and the permission dot (the strongest of the chats) left of the `+`. */
export const ChatsFolded: Story = {
  args: { ...SECTIONS_ARGS, collapsedSections: new Set<DevelopSection>(['chats']) },
  render: (args) => <FoldableList {...args} />,
};

/** Bots folded: `(4)` and the permission dot. */
export const BotsFolded: Story = {
  args: { ...SECTIONS_ARGS, collapsedSections: new Set<DevelopSection>(['bots']) },
  render: (args) => <FoldableList {...args} />,
};

/** Worktrees folded: `(4)` (the worktrees of every repository) and the permission dot; the Chats and Bots sections have no height cap. */
export const WorktreesFolded: Story = {
  args: { ...SECTIONS_ARGS, collapsedSections: new Set<DevelopSection>(['worktrees']) },
  render: (args) => <FoldableList {...args} />,
};

/** All three folded: only the headings. */
export const AllSectionsFolded: Story = {
  args: { ...SECTIONS_ARGS, collapsedSections: new Set<DevelopSection>(['chats', 'bots', 'worktrees']) },
  render: (args) => <FoldableList {...args} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('button', { name: /Worktrees/ })).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(canvas.getByRole('button', { name: /Worktrees/ }));
    await expect(canvas.getByRole('button', { name: /Worktrees/ })).toHaveAttribute('aria-expanded', 'true');
  },
};

/** A default-branch row whose session is being made. */
export const OpeningDefaultBranch: Story = {
  args: { groups: buildDevelopGroups([], [REPO, OTHER_REPO], []), selectedId: null, pendingRepoId: REPO.id },
};

const CREATING = [
  { key: 'c1', repoId: REPO.id, name: 'noi-new-thing', status: 'pending' as const, sessionId: null },
  { key: 'c2', repoId: REPO.id, name: 'a-second', status: 'pending' as const, sessionId: null },
];

/** Worktrees being made (docs/design.md §59 「作成を裏で進める」): placeholder rows under the repository, sorted by name where the sessions will be: dimmed, a spinner for the mark, `Creating…` on the second line, no add-session button or menu; they can be chosen. */
export const Creating: Story = {
  args: { groups: buildDevelopGroups(SESSIONS, [REPO, OTHER_REPO], STATUS, undefined, undefined, CREATING) },
};

/** The placeholder row is the chosen one (no session is chosen). */
export const CreatingSelected: Story = {
  args: {
    groups: buildDevelopGroups(SESSIONS, [REPO, OTHER_REPO], STATUS, undefined, undefined, CREATING),
    selectedId: null,
    selectedChatId: null,
    selectedCreatingKey: 'c1',
  },
};

/** A detached or missing clone has no row; with no worktree either, no heading: the list is empty. */
export const Empty: Story = {
  args: { groups: buildDevelopGroups([], [{ ...REPO, clone_branch: null }], []), selectedId: null },
};

/** The row menu: Delete asks the screen to confirm. */
export const RowMenu: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Actions for demo-x' }));
    const item = await within(document.body).findByRole('menuitem', { name: 'Delete' });
    await userEvent.click(item);
    await expect(args.onDelete).toHaveBeenCalledTimes(1);
  },
};

/** A worktree with 2 chats or more: its first row's menu has Close session above Delete. */
export const CloseSession: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getAllByRole('button', { name: 'Actions for fix-login' })[0]!);
    const items = await within(document.body).findAllByRole('menuitem');
    await expect(items.map((i) => i.textContent)).toEqual(['Close session', 'Delete']);
    await userEvent.click(items[0]!);
    await expect(args.onCloseChat).toHaveBeenCalledTimes(1);
  },
};

/** A worktree with 2 chats or more: the second row's menu has Close session only (Delete is on the first row). */
export const SecondRowMenu: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getAllByRole('button', { name: 'Actions for fix-login' })[1]!);
    const items = await within(document.body).findAllByRole('menuitem');
    await expect(items.map((i) => i.textContent)).toEqual(['Close session']);
  },
};

/** The "…" menu of fix-login's second row, just above i55-callers which is being deleted. For the eye: the stacking is not checked by `play` (#1244, docs/design.md §49 「重なりの順」); check that the menu is drawn over the dimmed row, not under it. */
export const MenuAboveDeletingRow: Story = {
  args: {
    groups: buildDevelopGroups(SESSIONS, [REPO, OTHER_REPO], STATUS, undefined, new Set([2])),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getAllByRole('button', { name: 'Actions for fix-login' })[1]!);
    const items = await within(document.body).findAllByRole('menuitem');
    await expect(items.map((i) => i.textContent)).toEqual(['Close session']);
  },
};

/** The row's add-session button adds a chat to the worktree. */
export const AddSession: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getAllByRole('button', { name: 'New session in i55-callers' })[0]!);
    await expect(args.onAddChat).toHaveBeenCalledTimes(1);
    await expect(args.onSelect).not.toHaveBeenCalled();
  },
};

/** The default-branch row with 2 chats: its "…" has Close session only (the clone is not deleted from here). */
export const DefaultBranchWithTwoChats: Story = {
  args: {
    groups: buildDevelopGroups(
      [worktree(5, 1, 'serpiff', 'main', { worktree_mode: 'external' })],
      [{ ...REPO, clone_branch: 'main', clone_session_id: 5 }],
      [
        { session_id: 5, chat_id: 51, title: 'Review the plan', claude: null, removing: false },
        { session_id: 5, chat_id: 52, title: '', claude: 'busy', removing: false },
      ],
    ),
    selectedId: 5,
    selectedChatId: 51,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getAllByRole('button', { name: 'Actions for serpiff' })[0]!);
    const items = await within(document.body).findAllByRole('menuitem');
    await expect(items.map((i) => i.textContent)).toEqual(['Close session']);
  },
};

const PR_HEAD = '7d2e4f60a1b2c3d4e5f60718293a4b5c6d7e8f90';
const pr = (number: number, title: string, state: 'open' | 'draft' | 'closed' | 'merged') => ({ number, title, state, head_sha: PR_HEAD });

/** The PR badge (docs/design.md §59 「ブランチの PR の印」) of each state, right of the branch; not clickable. The adopted pull request's branch column (`#N`) is the badge itself (open, merged and closed only). */
export const PrBadges: Story = {
  args: {
    groups: buildDevelopGroups(
      [
        worktree(1, 1, 'serpiff/open', 'noi/open', { branch_pr: pr(1131, 'Show the PR of a branch', 'open') }),
        worktree(2, 1, 'serpiff/draft', 'noi/draft', { branch_pr: pr(1132, 'Work in progress', 'draft') }),
        worktree(3, 1, 'serpiff/merged', 'noi/merged', { branch_pr: pr(1120, 'Add callers', 'merged') }),
        worktree(4, 1, 'serpiff/closed', 'noi/closed', { branch_pr: pr(1100, 'Dropped idea', 'closed') }),
        worktree(5, 1, 'serpiff/adopted', 'x', {
          kind: { type: 'pull_request', number: 1140 },
          title: 'An adopted pull request',
          pr_state: 'merged',
        }),
        worktree(6, 1, 'serpiff/adopted-draft', 'y', {
          kind: { type: 'pull_request', number: 1141 },
          title: 'An adopted draft pull request',
          pr_state: 'open',
          pr_draft: true,
        }),
      ],
      [REPO],
      [],
    ),
    selectedId: 1,
    selectedChatId: null,
  },
};

/** A worktree with 2 chats or more: the badge is right of the worktree's name on its first row. */
export const PrBadgeWithTwoChats: Story = {
  args: {
    groups: buildDevelopGroups(
      [worktree(1, 1, 'serpiff/fix-login', 'noi/fix-login', { branch_pr: pr(1131, 'Fix the login redirect', 'open') })],
      [REPO],
      [
        { session_id: 1, chat_id: 11, title: 'Fix the login redirect', claude: null, removing: false },
        { session_id: 1, chat_id: 12, title: 'Second chat', claude: null, removing: false },
      ],
    ),
    selectedId: 1,
    selectedChatId: 11,
  },
};

/** A narrow list: the branch is cut with `…` first, the badge keeps its size (each state). */
export const PrBadgeNarrow: Story = {
  args: {
    groups: buildDevelopGroups(
      (['open', 'draft', 'merged', 'closed'] as const).map((state, i) =>
        worktree(i + 1, 1, `serpiff/long-${state}`, `noi/a-very-long-branch-name-that-has-to-be-cut-too-${state}`, {
          branch_pr: pr(1131 + i, 'Long', state),
        }),
      ),
      [REPO],
      [],
    ),
    selectedId: 1,
    selectedChatId: null,
  },
  decorators: [
    (Story) => (
      <div style={{ width: 180 }}>
        <Story />
      </div>
    ),
  ],
};

/** The Checks mark (docs/design.md §29 「Develop の一覧」) right of the PR badge: failing / pending / success show; neutral, a merged PR and a result for another commit do not. The last row is an adopted pull request's session. */
export const ChecksMarks: Story = {
  args: {
    groups: buildDevelopGroups(
      [
        ...(
          [
            ['failing', 'open', { checks_state: 'failing' }],
            ['pending', 'draft', { checks_state: 'pending' }],
            ['success', 'open', { checks_state: 'success' }],
            ['neutral', 'open', { checks_state: 'neutral' }],
            ['merged', 'merged', { checks_state: 'success' }],
            ['older', 'open', { checks_state: 'failing', checks_sha: 'older0000' }],
          ] as const
        ).map(([dir, state, over], i) =>
          worktree(i + 1, 1, `serpiff/${dir}`, `noi/${dir}`, { branch_pr: pr(1200 + i, `Checks ${dir}`, state), checks_sha: PR_HEAD, ...over }),
        ),
        worktree(7, 1, 'serpiff/adopted', 'x', {
          kind: { type: 'pull_request', number: 1140 },
          title: 'An adopted pull request',
          pr_state: 'open',
          checks_state: 'failing',
          checks_sha: '3f9a1c2d5e7b8a90c1d2e3f40516273849a0b1c2',
        }),
      ],
      [REPO],
      [],
    ),
    selectedId: 1,
    selectedChatId: null,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('img', { name: 'Checks failing' })).toBeInTheDocument();
    await expect(canvas.getAllByRole('img', { name: /^Checks/ })).toHaveLength(4);
  },
};

/** With 2 chats the badge and the Checks mark are right of the worktree's name. */
export const ChecksMarkWithTwoChats: Story = {
  args: {
    groups: buildDevelopGroups(
      [worktree(1, 1, 'serpiff/fix-login', 'noi/fix-login', { branch_pr: pr(1131, 'Fix the login redirect', 'open'), checks_state: 'pending', checks_sha: PR_HEAD })],
      [REPO],
      [
        { session_id: 1, chat_id: 11, title: 'Fix the login redirect', claude: null, removing: false },
        { session_id: 1, chat_id: 12, title: 'Second chat', claude: null, removing: false },
      ],
    ),
    selectedId: 1,
    selectedChatId: 11,
  },
};

/** The conflict mark (docs/design.md §59 「コンフリクトの印」) right of the Checks mark: the first worktree has 1 chat (2nd line), the second has 2 (first line's right); the others show none (mergeable, another head). */
export const ConflictMarks: Story = {
  args: {
    groups: buildDevelopGroups(
      [
        worktree(1, 1, 'serpiff/fix-login', 'noi/fix-login', {
          branch_pr: pr(1131, 'Fix the login redirect', 'open'),
          checks_state: 'success',
          checks_sha: PR_HEAD,
          conflict_state: 'conflicting',
          conflict_sha: PR_HEAD,
        }),
        worktree(2, 1, 'serpiff/i55-callers', 'noi/i55-callers', {
          branch_pr: pr(1120, 'Callers', 'open'),
          checks_state: 'failing',
          checks_sha: PR_HEAD,
          conflict_state: 'conflicting',
          conflict_sha: PR_HEAD,
        }),
        worktree(3, 1, 'serpiff/other-work', 'noi/other-work', {
          branch_pr: pr(1140, 'Other', 'open'),
          checks_state: 'pending',
          checks_sha: PR_HEAD,
          conflict_state: 'mergeable',
          conflict_sha: PR_HEAD,
        }),
        worktree(4, 1, 'serpiff/older', 'noi/older', {
          branch_pr: pr(1141, 'Older', 'open'),
          conflict_state: 'conflicting',
          conflict_sha: 'older0000',
        }),
      ],
      [REPO],
      [
        { session_id: 1, chat_id: 11, title: 'Fix the login redirect', claude: null, removing: false },
        { session_id: 2, chat_id: 21, title: 'Callers', claude: null, removing: false },
        { session_id: 2, chat_id: 22, title: 'Second chat', claude: null, removing: false },
      ],
    ),
    selectedId: 1,
    selectedChatId: 11,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getAllByRole('img', { name: 'Conflicts with the base branch' })).toHaveLength(2);
    // On the 1st line of the 2-chat row (i55-callers) the mark follows Checks failing.
    const failing = canvas.getByRole('img', { name: 'Checks failing' });
    const next = failing.nextElementSibling;
    await expect(next?.getAttribute('aria-label')).toBe('Conflicts with the base branch');
  },
};

/** Worktrees being deleted (docs/design.md §59 「削除を裏で進める」): every row of the worktree is dimmed with a spinner and `Deleting…` in place of the mark, cannot be chosen, and has no add-session button or `…`. fix-login (2 chats) is deleted by this window (a pending DELETE), i55-callers by the status (`removing`, another window or the CLI). */
export const Deleting: Story = {
  args: {
    groups: buildDevelopGroups(
      SESSIONS,
      [REPO, OTHER_REPO],
      STATUS.map((e) => (e.session_id === 2 ? { ...e, removing: true } : e)),
      undefined,
      new Set([1]),
    ),
    selectedId: 3,
    selectedChatId: 31,
  },
};

/** The repository's DELETE is in flight (docs/design.md §59 「リポジトリの見出し」, §1「削除中の表示」): the heading shows a spinner and `Deleting…` (no `+` or `✕`, not on hover), and its rows are dimmed, cannot be chosen and have no add-session button or `…`. The other repository is as usual. */
export const DeletingRepository: Story = {
  args: {
    groups: buildDevelopGroups(SESSIONS, [REPO, OTHER_REPO], STATUS, undefined, undefined, undefined, new Set([REPO.id])),
    selectedId: 3,
    selectedChatId: 31,
  },
};

/** The chosen row is in the repository being deleted: it stays the current one (selected background, not closed), dimmed like its neighbours and not clickable. */
export const DeletingRepositorySelected: Story = {
  args: {
    groups: buildDevelopGroups(SESSIONS, [REPO, OTHER_REPO], STATUS, undefined, undefined, undefined, new Set([REPO.id])),
    selectedId: 2,
    selectedChatId: 21,
  },
};

/** The chosen row is the one being deleted (before the screen has moved the choice to the clone's row): dimmed with a spinner, its selected background kept. */
export const SelectedDeleting: Story = {
  args: {
    groups: buildDevelopGroups(SESSIONS, [REPO, OTHER_REPO], STATUS, undefined, new Set([2])),
    selectedId: 2,
    selectedChatId: 21,
  },
};

/** A repository with a very long name: only the name is cut with `…`; the avatar stays on the left, and the `+` (shown on hover) on the right is not squeezed. */
export const LongRepoName: Story = {
  decorators: [
    (Story) => (
      <>
        {/* Shows the hover-only "+" without hovering. */}
        <style>{'button[class*="groupAdd"] { visibility: visible !important; }'}</style>
        <Story />
      </>
    ),
  ],
  args: {
    groups: buildDevelopGroups(
      SESSIONS,
      [REPO, { ...OTHER_REPO, name: 'a-repository-with-a-name-that-is-far-too-long-for-the-panel' }],
      STATUS,
    ),
  },
};

/** The owner's avatar could not be read (offline, etc.): each heading shows the book icon in its place, at the same 12px. The other stories load the avatar from GitHub, so they show the placeholder circle offline. */
export const AvatarUnreadable: Story = {
  play: async ({ canvasElement }) => {
    for (const img of canvasElement.querySelectorAll('img')) img.dispatchEvent(new Event('error'));
  },
};

/** Folded repositories (docs/design.md §59 「リポジトリごとに畳む」): no rows, `(N)` after the name, and the strongest mark of the rows at the right (the first repository: permission, counted with the working one in its label; the second: the bell). */
export const Folded: Story = {
  args: { collapsedRepos: new Set([REPO.id, OTHER_REPO.id]), onToggleRepo: fn() },
};

/** One repository folded, the other open (no count or mark while open). The selected row stays selected in the open one. */
export const FoldedOne: Story = {
  args: { collapsedRepos: new Set([REPO.id]), onToggleRepo: fn() },
};

/** Marks of a folded heading: busy only (a pulsing dot), and a repository whose Claudes are all idle (no mark). */
export const FoldedBusyAndIdle: Story = {
  args: {
    collapsedRepos: new Set([REPO.id, OTHER_REPO.id]),
    onToggleRepo: fn(),
    groups: buildDevelopGroups(
      SESSIONS,
      [REPO, OTHER_REPO],
      [
        { session_id: 1, chat_id: 11, title: '', claude: 'busy', removing: false },
        { session_id: 2, chat_id: 21, title: '', claude: 'idle', removing: false },
        { session_id: 3, chat_id: 31, title: '', claude: 'idle', removing: false },
        { session_id: 4, chat_id: 41, title: '', claude: 'idle', removing: false },
      ],
    ),
  },
};

function NarrowScope({ children }: { children: ReactNode }) {
  useEffect(() => {
    document.documentElement.setAttribute('data-narrow', '');
    return () => document.documentElement.removeAttribute('data-narrow');
  }, []);
  return <>{children}</>;
}

/** The narrow screen (§98), where the heading has no `+` / `✕`: the mark stays at the right edge, also while hovered. */
export const FoldedNarrow: Story = {
  args: { collapsedRepos: new Set([REPO.id, OTHER_REPO.id]), onToggleRepo: fn(), onNew: undefined, onNewIn: undefined, onDeleteRepo: undefined },
  decorators: [
    (Story) => (
      <NarrowScope>
        <Story />
      </NarrowScope>
    ),
  ],
};

/** Hovering a folded heading puts the `+` and `✕` in the mark's place; the mark is back when the pointer leaves. */
export const FoldedHover: Story = {
  args: { collapsedRepos: new Set([REPO.id, OTHER_REPO.id]), onToggleRepo: fn() },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.hover(canvas.getAllByRole('button', { expanded: false })[0]!);
  },
};

/** A long name is cut with `…` while the chevron, the avatar, `(N)` and the mark keep their size. */
export const FoldedLongRepoName: Story = {
  args: {
    collapsedRepos: new Set([REPO.id, OTHER_REPO.id]),
    onToggleRepo: fn(),
    groups: buildDevelopGroups(
      SESSIONS,
      [REPO, { ...OTHER_REPO, name: 'a-repository-with-a-name-that-is-far-too-long-for-the-panel' }],
      STATUS,
    ),
  },
};

function ToggleableList(args: ComponentProps<typeof DevelopList>) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<number>>(new Set());
  return (
    <DevelopList
      {...args}
      collapsedRepos={collapsed}
      onToggleRepo={(id) =>
        setCollapsed((prev) => {
          const next = new Set(prev);
          if (!next.delete(id)) next.add(id);
          return next;
        })
      }
    />
  );
}

/** The heading's button folds and unfolds; the `+` beside it does not. */
export const ToggleRepository: Story = {
  render: (args) => <ToggleableList {...args} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toggle = canvas.getAllByRole('button', { expanded: true })[0]!;
    await userEvent.click(toggle);
    await expect(canvas.getAllByRole('button', { expanded: false })[0]!).toBeTruthy();
    await userEvent.click(canvas.getAllByRole('button', { expanded: false })[0]!);
    await expect(canvas.getAllByRole('button', { expanded: true })[0]!).toBeTruthy();
  },
};

/** The Bots section above the worktrees (docs/design.md §76): the same marks as the worktrees' (busy, permission, done), the chat's name on the second line. */
export const WithBots: Story = {
  args: { bots: { bots: BOTS, selectedBotId: null, ...botHandlers } },
};

/** A bot whose scheduled run failed shows a warning besides its mark (docs/design.md §77); it goes when Schedules is opened. */
export const BotScheduleAlert: Story = {
  args: { bots: { bots: BOTS.map((b) => (b.id === 1 ? { ...b, schedule_alert: true, schedules: 2 } : b)), selectedBotId: null, ...botHandlers } },
};

/** A bot is the chosen row: the worktrees have none. */
export const BotSelected: Story = {
  args: { selectedId: null, selectedChatId: null, bots: { bots: BOTS, selectedBotId: 2, ...botHandlers } },
};

/** With no bot the heading and `+` stay. */
export const NoBots: Story = {
  args: { bots: { bots: [], selectedBotId: null, ...botHandlers } },
};

/** With no repository the Bots section is still there. */
export const BotsWithNoRepository: Story = {
  args: { groups: buildDevelopGroups([], [], []), selectedId: null, bots: { bots: BOTS.slice(0, 2), selectedBotId: null, ...botHandlers } },
};

/** The row's "…": Schedules, GitHub…, Look around…, Memory…, Edit…, Open folder, New chat and Delete. */
export const BotRowMenu: Story = {
  args: { bots: { bots: BOTS, selectedBotId: null, ...botHandlers } },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Actions for release' }));
    const menu = within(await within(document.body).findByRole('menu'));
    await expect(menu.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Schedules', 'GitHub…', 'Look around…', 'Memory…', 'Edit…', 'Open folder', 'New chat', 'Delete']);
    await userEvent.click(menu.getByRole('menuitem', { name: 'Delete' }));
    await expect(args.bots!.onDelete).toHaveBeenCalledWith(BOTS[1]);
  },
};

/** Many bots: the section scrolls by itself before the worktrees do. */
export const ManyBots: Story = {
  args: {
    bots: { bots: Array.from({ length: 12 }, (_, i) => bot(i + 1, `bot-${i + 1}`, i === 3 ? 'busy' : null)), selectedBotId: 5, ...botHandlers },
  },
};

/** The Chats section at the top, above the Bots (docs/design.md §104): the same marks as the worktrees', one line per chat. */
export const WithChats: Story = {
  args: { standalone: { chats: CHATS, selectedChatId: null, ...chatHandlers }, bots: { bots: BOTS.slice(0, 2), selectedBotId: null, ...botHandlers } },
};

/** A chat is the chosen row: the worktrees and the bots have none. */
export const ChatSelected: Story = {
  args: { selectedId: null, selectedChatId: null, standalone: { chats: CHATS, selectedChatId: 2, ...chatHandlers } },
};

/** With no chat the heading and `+` stay. */
export const NoChats: Story = {
  args: { standalone: { chats: [], selectedChatId: null, ...chatHandlers } },
};

/** The row's "…": Rename, Open folder and Delete. */
export const ChatRowMenu: Story = {
  args: { standalone: { chats: CHATS, selectedChatId: null, ...chatHandlers } },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Actions for A regex question' }));
    const menu = within(await within(document.body).findByRole('menu'));
    await expect(menu.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Rename…', 'Open folder', 'Delete']);
    await userEvent.click(menu.getByRole('menuitem', { name: 'Rename…' }));
    await expect(args.standalone!.onRename).toHaveBeenCalledWith(CHATS[1]);
  },
};

/** Many chats: the section scrolls by itself before the worktrees do. */
export const ManyChats: Story = {
  args: {
    standalone: { chats: Array.from({ length: 14 }, (_, i) => chat(i + 1, `Chat number ${i + 1}`, i === 3 ? 'busy' : null)), selectedChatId: 5, ...chatHandlers },
  },
};

/** From outside (docs/design.md §98): the worktrees that have a session and their marks, and no `+` (list or heading), no ✕, no add-session button, no menu, no Chats or Bots section. */
export const FromOutside: Story = {
  args: {
    groups: buildDevelopGroups(SESSIONS, [REPO, OTHER_REPO], STATUS),
    onNew: undefined,
    onNewIn: undefined,
    onDelete: undefined,
    onDeleteRepo: undefined,
    onAddChat: undefined,
    onCloseChat: undefined,
    bots: undefined,
    standalone: undefined,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('button', { name: /fix-login/ })).toBeInTheDocument();
    await expect(canvas.queryByRole('button', { name: /^New worktree/ })).toBeNull();
    await expect(canvas.queryByRole('button', { name: /^Actions for/ })).toBeNull();
    await expect(canvas.queryByRole('button', { name: /^New session in/ })).toBeNull();
    await expect(canvas.queryByRole('button', { name: /^Delete repository/ })).toBeNull();
  },
};
