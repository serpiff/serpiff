import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { BRANCH_INFO, FILES, REPO, SETTINGS } from '../../../.storybook/fixtures';
import { narrowScreen } from '../../../.storybook/narrow';
import { keys, scopedKeys } from '../../api/queries';
import type { DevelopStatusEntry, SessionRecord, WorktreeChanges } from '../../api/types';
import { type ChatItem, initialChatState } from '../../lib/claudeChat';
import { buildDevelopGroups } from '../../lib/develop';
import type { WorktreeChangesState } from '../../lib/useWorktreeChanges';
import { HeaderModeToggle } from '../AppModeToggle/HeaderModeToggle';
import { ClaudeChatView } from '../ClaudeChat/ClaudeChatView';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { SearchProvider } from '../Search/SearchContext';
import { BranchPrBadge } from './BranchPrBadge';
import { DevelopChanges } from './DevelopChanges';
import { DevelopList } from './DevelopList';
import { NarrowDevelopHeader } from './NarrowDevelopHeader';
import screen from './DevelopScreen.module.css';

// docs/design.md §98 「画面（狭い画面）」: the three full screens of the narrow Develop (the list, the chat, the changes), in a phone-sized frame. The real screen is
// `DevelopScreen`, which reads the server; these compose the same parts from fixtures.
const worktree = (id: number, dir: string, branch: string, over: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  develop_position: null,
  repo_id: 1,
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
const PR = { number: 12, title: 'Show callers of a function', state: 'open', head_sha: 'c'.repeat(40) } as const;
const SESSIONS = [
  worktree(1, 'serpiff/i55-callers', 'noi/i55-callers', { branch_pr: PR }),
  worktree(2, 'serpiff/fix-login', 'noi/fix-login'),
  worktree(3, 'serpiff/a-very-long-worktree-name-that-has-to-be-cut', 'noi/a-very-long-branch-name'),
];
const STATUS: DevelopStatusEntry[] = [
  { session_id: 1, chat_id: 11, title: 'Show callers', claude: 'busy', removing: false },
  { session_id: 2, chat_id: 21, title: '', claude: 'permission', removing: false },
  { session_id: 3, chat_id: 31, title: '', claude: 'idle', removing: false },
];

const Frame = ({ children, width = 390 }: { children: React.ReactNode; width?: number }) => (
  <div style={{ width, height: 720, margin: '0 auto', display: 'flex', flexDirection: 'column', background: 'var(--bg)', color: 'var(--text)', border: '1px solid var(--border)', overflow: 'hidden', position: 'relative' }}>
    {children}
  </div>
);

const meta = {
  title: 'Develop/NarrowDevelop',
  parameters: { layout: 'fullscreen' },
  beforeEach: () => narrowScreen(),
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

/** The list: the Review | Develop toggle on top, then the same rows as the desktop (the marks, the PR badge, the order); no `+`, no row menu, no Bots. */
export const List: Story = {
  render: () => (
    <Frame>
      <div className={screen.narrowTop}>
        <HeaderModeToggle />
      </div>
      <div className={screen.narrowList}>
        <DevelopList groups={buildDevelopGroups(SESSIONS, [REPO], STATUS)} selectedId={1} selectedChatId={11} onSelect={fn()} />
      </div>
    </Frame>
  ),
};

/** The list with the worktree section folded (docs/design.md §59 「区画ごとに畳む」, §98): the heading says `(3)` and shows the permission dot; Bots is not shown on the narrow screen. */
export const ListFolded: Story = {
  render: () => (
    <Frame>
      <div className={screen.narrowTop}>
        <HeaderModeToggle />
      </div>
      <div className={screen.narrowList}>
        <DevelopList groups={buildDevelopGroups(SESSIONS, [REPO], STATUS)} selectedId={1} selectedChatId={11} onSelect={fn()} collapsedSections={new Set(['worktrees'])} onToggleSection={fn()} />
      </div>
    </Frame>
  ),
};

const conversation: ChatItem[] = [
  { kind: 'user', id: 1, text: 'Add a Callers section to the sidebar.', attachments: [] },
  {
    kind: 'assistant',
    id: 2,
    markdown: 'I added it. The query:',
    html: '<p>I added it. The query:</p><pre><code>SELECT caller.name, caller.path, caller.line_number FROM calls WHERE callee = ?1 ORDER BY path</code></pre><table><tr><th>File</th><th>Callers</th><th>Notes</th></tr><tr><td>src/a_very_long_file_name.rs</td><td>12</td><td>all in one module</td></tr></table>',
  },
  {
    kind: 'permission',
    id: 3,
    requestId: 'r1',
    toolName: 'Bash',
    description: 'Run the tests',
    input: { command: 'cargo test --workspace --no-fail-fast' },
    alwaysMode: 'acceptEdits',
    status: 'pending',
  },
];

function ChatScreen({ width }: { width?: number }) {
  return (
    <Frame width={width}>
      <NarrowDevelopHeader name="i55-callers" pr={<BranchPrBadge pr={PR} href="https://github.com/noi/serpiff/pull/12" />} view="chat" changesCount={5} canToggle onBack={fn()} onToggle={fn()} menuOpen={false} onMenu={fn()} />
      <ClaudeChatView
        state={{ ...initialChatState(), ready: true, items: conversation, running: true, mode: 'default', model: 'claude-opus-4-8', cwd: '/work/serpiff' }}
        notice={null}
        model="opus"
        effort="medium"
        mode="manual"
        sessions={[]}
        onSend={fn(() => true)}
        onAnswer={fn()}
        onInterrupt={fn()}
        onEnd={fn()}
        onSelectConversation={fn()}
        onModel={fn()}
        onEffort={fn()}
        onMode={fn()}
        onDismissError={fn()}
        onReconnect={fn()}
      />
    </Frame>
  );
}

/** The chat: `←`, the name (cut) with the PR badge, Changes and "⋯"; the code and the table scroll in their frames, the permission card wraps, and the box has model, mode and effort in one row. */
export const Chat: Story = { render: () => <ChatScreen /> };

/** A phone under 400px: the box has one `Settings` button in place of the row. */
export const ChatSmallPhone: Story = {
  beforeEach: () => narrowScreen(360),
  render: () => <ChatScreen width={360} />,
};

/** The header with a long name: it is cut, and the PR badge and the buttons keep their size. */
export const HeaderLongName: Story = {
  render: () => (
    <Frame>
      <NarrowDevelopHeader name="a-very-long-worktree-name-that-has-to-be-cut" pr={<BranchPrBadge pr={PR} href="https://github.com/noi/serpiff/pull/12" />} view="chat" changesCount={128} canToggle onBack={fn()} onToggle={fn()} menuOpen onMenu={fn()} />
    </Frame>
  ),
};

const SNAP = { base: 'b'.repeat(40), tree: 'c'.repeat(40) };
const SESSION = BRANCH_INFO.id;
const answer: WorktreeChanges = { range: 'branch', base_sha: SNAP.base, tree_sha: SNAP.tree, head_sha: 'h'.repeat(40), commits_ahead: 3, uncommitted_files: 2, files: 5, pr_number: null, pr_has_more: false };
const changesState: WorktreeChangesState = { data: answer, error: null, loading: false, refresh: fn() };
const DEVELOP_FILES = FILES.slice(0, 5).map((f) => ({ ...f, viewed: false, collapsed: false, changed_since_viewed: false, auto_viewed: false }));

/** The changes: `←`, the name, `Chat`; the band has `Branch | Unpushed` and Files (the sheet of Review's narrow screen); the diff is Unified. */
export const Changes: Story = {
  parameters: {
    queryData: [
      [keys.session(SESSION), BRANCH_INFO],
      [keys.settings(), SETTINGS],
      [scopedKeys.files(SESSION, SNAP), DEVELOP_FILES],
    ],
  },
  render: () => (
    <DiffSourceProvider readOnly commit={null} snapshot={SNAP}>
      <SearchProvider sessionId={SESSION}>
        <Frame>
          <NarrowDevelopHeader name="i55-callers" pr={<BranchPrBadge pr={PR} href="https://github.com/noi/serpiff/pull/12" />} view="changes" changesCount={5} canToggle onBack={fn()} onToggle={fn()} menuOpen={false} onMenu={fn()} />
          <DevelopChanges
            sessionId={SESSION}
            range="branch"
            hasPrTarget
            onRange={fn()}
            baseName="main"
            changes={changesState}
            busy={false}
            chatName="i55-callers"
            covered={false}
            filesButton={<button type="button" className={screen.narrowFiles}>Files</button>}
          />
        </Frame>
      </SearchProvider>
    </DiffSourceProvider>
  ),
};
