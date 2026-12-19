import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import type { FileThread, Thread } from '../../api/types';
import { withEmptySearch } from '../../../.storybook/decorators';
import { BOT, DIFF_ROWS, ME, REVIEWED_AT, REVIEWER, SESSION_INFO, THREAD, threadComment } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import { useAppStore } from '../../store';
import { ThreadCard } from './ThreadCard';

const PENDING_ONLY: Thread = {
  ...THREAD,
  can_resolve: false,
  comments: [threadComment('P1', ME, 'Maybe name this `keepToastsUp`.', '<p>Maybe name this <code>keepToastsUp</code>.</p>', { pending: true, mine: true })],
};

/** Replied to after the viewer's last submitted review (`REVIEWED_AT`): the reply is New. */
const WITH_NEW_REPLY: Thread = {
  ...THREAD,
  comments: [
    threadComment('C1', ME, 'Should `patched` be reset when the story unmounts?', '<p>Should <code>patched</code> be reset when the story unmounts?</p>', { published_at: '2026-10-10T09:00:00Z' }),
    threadComment('C2', REVIEWER, 'Yes, fixed in the next commit.', '<p>Yes, fixed in the next commit.</p>', { published_at: '2026-10-10T15:30:00Z' }),
  ],
};
/** The `useThreads` cache the card reads the New boundary from. */
const threadsSeed = (last_review_at: string | null) =>
  [[keys.threads(SESSION_INFO.id), { head_sha: SESSION_INFO.head_sha, last_review_at, threads: [], poll_interval_secs: 0 }]] as const;

const meta = {
  title: 'DiffView/ThreadCard',
  component: ThreadCard,
  args: {
    sessionId: SESSION_INFO.id,
    thread: THREAD,
    headMatches: true,
    folded: false,
    onToggleFold: fn(),
    sideMark: undefined,
    rows: DIFF_ROWS,
  },
  argTypes: { sessionId: { control: false }, thread: { control: false }, rows: { control: false } },
  decorators: [
    (Story) => (
      <div style={{ width: 560, margin: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
    withEmptySearch,
  ],
} satisfies Meta<typeof ThreadCard>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A published thread: Resolve and Reply in the foot, Delete on the viewer's own comment. */
export const Open: Story = {};

export const Folded: Story = { args: { folded: true } };
export const Resolved: Story = { args: { thread: { ...THREAD, resolved: true, resolved_by: 'mika-dev' } } };
export const ResolvedFolded: Story = { args: { thread: { ...THREAD, resolved: true, resolved_by: 'mika-dev' }, folded: true } };
/** Nobody can resolve it (no permission): only Reply. */
export const CannotResolve: Story = { args: { thread: { ...THREAD, can_resolve: false } } };
/** The viewer's own unpublished comment: Pending chip, Edit and Delete, no foot. */
export const PendingComment: Story = { args: { thread: PENDING_ONLY } };
export const PendingFolded: Story = { args: { thread: PENDING_ONLY, folded: true } };
export const MixedPublishedAndPending: Story = {
  args: {
    thread: {
      ...THREAD,
      comments: [...THREAD.comments, threadComment('P2', ME, 'Pushing the fix now.', '<p>Pushing the fix now.</p>', { pending: true, mine: true })],
    },
  },
};
/** A reply published after the last review: the New chip next to the reply's time. */
export const NewReply: Story = { args: { thread: WITH_NEW_REPLY }, parameters: { queryData: threadsSeed(REVIEWED_AT) } };
export const NewReplyFolded: Story = { args: { thread: WITH_NEW_REPLY, folded: true }, parameters: { queryData: threadsSeed(REVIEWED_AT) } };
/** No review submitted yet: nothing is New. */
export const NoReviewYet: Story = { args: { thread: WITH_NEW_REPLY }, parameters: { queryData: threadsSeed(null) } };
export const BotComment: Story = {
  args: {
    thread: {
      ...THREAD,
      can_resolve: false,
      comments: [threadComment('B1', BOT, 'Coverage dropped by 0.4%.', '<p>Coverage dropped by 0.4%.</p>')],
    },
  },
};
export const MultiLineRange: Story = { args: { thread: { ...THREAD, line: 21, start_line: 19 } } };
export const BaseSide: Story = { args: { thread: { ...THREAD, side: 'left', line: 19 }, sideMark: 'base' } };
export const HeadSideMark: Story = { args: { sideMark: 'head' } };
/** The line the comment was made on no longer exists in the head: "was L20", shown in the file's tail (it carries the viewer's own pending comment, so it's not in the Outdated block). */
export const OutdatedTail: Story = {
  args: {
    thread: {
      ...THREAD,
      outdated: true,
      line: null,
      comments: [...THREAD.comments, threadComment('P2', ME, 'Pushing the fix now.', '<p>Pushing the fix now.</p>', { pending: true, mine: true })],
    },
  },
};
/** A card in the file's "Outdated" block: the same actions as an inline card (Reply, Resolve, Edit and Delete on your own comment). */
export const InOutdatedBlock: Story = {
  args: { thread: { ...THREAD, outdated: true, line: null } },
};
/** A resolved thread in the "Outdated" block: folded to "Resolved by ..." by default. */
export const InOutdatedBlockResolved: Story = {
  args: {
    thread: { ...THREAD, outdated: true, line: null, resolved: true, resolved_by: 'mika-dev' },
    folded: true,
  },
};
/** The session's head is behind GitHub's: the position reads "at the new head". */
export const HeadBehind: Story = { args: { headMatches: false } };
/** Reply was pressed: the foot becomes an editor. */
export const Replying: Story = {
  beforeEach: () => {
    useAppStore.getState().openReplyDraft(THREAD.id, THREAD.path, THREAD.side, 20);
  },
};
/** Edit was pressed on the viewer's own pending comment. */
export const EditingPending: Story = {
  args: { thread: PENDING_ONLY },
  beforeEach: () => {
    useAppStore.getState().openCommentDraft(THREAD.path, THREAD.side, 20, { commentId: 'P1', text: 'Maybe name this `keepToastsUp`.' });
  },
};
/** Edit was pressed on the viewer's own published comment: the editor's button reads "Submit". */
export const EditingPublished: Story = {
  beforeEach: () => {
    useAppStore.getState().openCommentDraft(THREAD.path, THREAD.side, 20, {
      commentId: 'C2',
      editThreadId: THREAD.id,
      text: 'Yes, the cleanup function does that.',
    });
  },
};
export const LongComment: Story = {
  args: {
    thread: {
      ...THREAD,
      comments: [
        threadComment(
          'L1',
          REVIEWER,
          'A longer review comment that wraps over several lines so the card height, the avatar alignment and the foot spacing can be judged: the story patches `window.setTimeout` for the whole page, and that has to be undone when the story unmounts, otherwise later stories inherit it.\n\n- restore in the cleanup\n- cover the double mount',
          '<p>A longer review comment that wraps over several lines so the card height, the avatar alignment and the foot spacing can be judged: the story patches <code>window.setTimeout</code> for the whole page, and that has to be undone when the story unmounts, otherwise later stories inherit it.</p><ul><li>restore in the cleanup</li><li>cover the double mount</li></ul>',
        ),
        ...THREAD.comments.slice(1),
      ],
    },
  },
};

// A thread on the file as a whole (Issue #801): no line, the position reads "File".
const FILE_THREAD: FileThread = {
  ...THREAD,
  subject: 'file',
  side: null,
  line: null,
  start_line: null,
  original_line: null,
};
/** A thread on the file as a whole: no line, the position reads "File". */
export const FileLevel: Story = { args: { thread: FILE_THREAD, rows: [] } };
/** The file left the PR's diff: marked "Outdated" in place. */
export const FileLevelOutdated: Story = { args: { thread: { ...FILE_THREAD, outdated: true }, rows: [] } };
/** Resolved: folded to "Resolved by ...". */
export const FileLevelResolved: Story = {
  args: { thread: { ...FILE_THREAD, resolved: true, resolved_by: 'mika-dev' }, rows: [], folded: true },
};
/** The viewer's own pending comment on the file: Pending chip, Edit and Delete, no foot. */
export const FileLevelPending: Story = {
  args: { thread: { ...FILE_THREAD, can_resolve: false, comments: PENDING_ONLY.comments }, rows: [] },
};
