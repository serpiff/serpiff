import type { Meta, StoryObj } from '@storybook/react-vite';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { ConversationItem, LineThread, ThreadsInfo } from '../../api/types';
import { inSidebar, withEmptySearch } from '../../../.storybook/decorators';
import { CONVERSATION, FILES, ME, REVIEWER, SESSION_INFO, THREAD, md, threadComment } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { ConversationPanel } from './ConversationPanel';

const SESSION_ID = SESSION_INFO.id;

const NO_THREADS: ThreadsInfo = { head_sha: SESSION_INFO.head_sha, last_review_at: null, threads: [], poll_interval_secs: 0 };

/** The session, its files and the threads: what the review cards read besides the conversation. */
function panelSeeds(threads: ThreadsInfo) {
  return [
    [keys.session(SESSION_ID), SESSION_INFO],
    [keys.files(SESSION_ID), FILES],
    [keys.threads(SESSION_ID), threads],
  ] as const;
}

function reviewThread(id: string, path: string, line: number, reviewIds: (string | null)[], over: Partial<LineThread> = {}): LineThread {
  return {
    ...THREAD,
    id,
    path,
    line,
    original_line: line,
    comments: reviewIds.map((reviewId, i) =>
      threadComment(`${id}-c${i}`, i % 2 === 0 ? REVIEWER : ME, i === 0 ? `Question on ${id}?` : `Answer ${i}.`, i === 0 ? `<p>Question on ${id}?</p>` : `<p>Answer ${i}.</p>`, {
        review_id: reviewId,
        url: 'https://github.com/o/r/pull/1#discussion_r1',
      }),
    ),
    ...over,
  };
}

const blankReview = (id: string, state: 'commented' | 'approved', at: string): ConversationItem => ({
  type: 'review',
  id,
  state,
  author: REVIEWER,
  submitted_at: at,
  body: '',
  body_rendered: md(''),
  mine: false,
});

const meta = {
  title: 'Sidebar/ConversationPanel',
  component: ConversationPanel,
  args: { sessionId: SESSION_ID },
  argTypes: { sessionId: { control: false } },
  parameters: { queryData: [[keys.conversation(SESSION_ID), CONVERSATION], ...panelSeeds(NO_THREADS)] },
  decorators: [inSidebar(340, 560), withEmptySearch],
} satisfies Meta<typeof ConversationPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The description, then reviews (with their state) and comments, oldest first. */
export const Default: Story = {};
export const NoDescriptionNoItems: Story = {
  parameters: {
    queryData: [
      [
        keys.conversation(SESSION_ID),
        { description: { ...CONVERSATION.description, body: '', body_rendered: md('') }, items: [], poll_interval_secs: 0 },
      ],
    ],
  },
};
export const Loading: Story = { parameters: { queryData: [] } };
export const LoadFailed: Story = {
  parameters: { queryData: [[keys.conversation(SESSION_ID), new ApiError(502, 'GitHub returned 502 Bad Gateway')]] },
};
export const DraftedComment: Story = {
  beforeEach: () => {
    useAppStore.setState({ conversationDrafts: { [SESSION_ID]: 'Thanks, the new stories look good.' } });
  },
};

/** One review per state (Approved, Changes requested, Commented, Dismissed) beside a comment: the
 * band and icon on the reviews only. */
export const AllReviewStates: Story = {
  parameters: {
    queryData: [
      [
        keys.conversation(SESSION_ID),
        {
          ...CONVERSATION,
          items: [
            ...CONVERSATION.items,
            {
              type: 'review',
              id: 'r4',
              state: 'commented',
              author: ME,
              submitted_at: '2026-10-02T07:00:00Z',
              body: 'A few nits inline.',
              body_rendered: md('<p>A few nits inline.</p>'),
              mine: false,
            },
            {
              type: 'review',
              id: 'r5',
              state: 'dismissed',
              author: ME,
              submitted_at: '2026-10-02T08:00:00Z',
              body: 'Superseded by the new commits.',
              body_rendered: md('<p>Superseded by the new commits.</p>'),
              mine: false,
            },
          ],
        },
      ],
    ],
  },
};

/** My own comment carries the pencil and the trash; my own review only the pencil. */
export const OwnItems: Story = {
  parameters: {
    queryData: [
      [
        keys.conversation(SESSION_ID),
        {
          ...CONVERSATION,
          items: [
            ...CONVERSATION.items,
            {
              type: 'review',
              id: 'r3',
              state: 'commented',
              author: ME,
              submitted_at: '2026-10-02T07:00:00Z',
              body: 'A few nits inline.',
              body_rendered: md('<p>A few nits inline.</p>'),
              mine: true,
            },
          ],
        },
      ],
    ],
  },
};

/** Editing my own comment. */
export const EditingOwnComment: Story = {
  parameters: OwnItems.parameters,
  beforeEach: () => {
    useAppStore.setState({
      conversationEdits: {
        [SESSION_ID]: { itemType: 'comment', itemId: 'c1', text: 'Fixed in 3f9a1c2 and 9b2d4e1.', original: 'Fixed in 3f9a1c2.', openedNonce: 0 },
      },
    });
  },
};

/** Reviews with the line comments they started (Issue #1019): a Changes requested review with a lone
 * thread (open) and a thread with a reply (folded, "1 reply"); a blank Commented review that only
 * holds a thread (no body box); an Approved one with a thread on a file the diff lacks (plain text,
 * not a link). A blank Commented review that only replied (`r6`) is not drawn. */
export const WithThreads: Story = {
  parameters: {
    queryData: [
      [
        keys.conversation(SESSION_ID),
        {
          ...CONVERSATION,
          items: [
            ...CONVERSATION.items,
            blankReview('r5', 'commented', '2026-10-02T06:00:00Z'),
            blankReview('r6', 'commented', '2026-10-02T07:00:00Z'),
          ],
        },
      ],
      ...panelSeeds({
        ...NO_THREADS,
        threads: [
          reviewThread('t1', 'web/src/components/Toast/ToastStack.tsx', 20, ['r1']),
          reviewThread('t2', 'web/src/components/Toast/ToastStack.tsx', 31, ['r1', 'r6']),
          reviewThread('t3', 'web/src/components/Toast/ToastStack.stories.tsx', 12, ['r5']),
          reviewThread('t4', 'web/src/components/Toast/Removed.tsx', 3, ['r2'], { resolved: true, resolved_by: 'noi' }),
        ],
      }),
    ],
  },
};
