import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, waitFor, within } from 'storybook/test';
import { useRef } from 'react';

import { keys } from '../../api/queries';
import type { FileDiff, FileEntry, FileThread, ThreadsInfo } from '../../api/types';
import { withEmptySearch } from '../../../.storybook/decorators';
import { DIFF_ROWS, ME, REVIEWER, SESSION_INFO, threadComment } from '../../../.storybook/fixtures';
import { FileDiffSection } from './FileDiffSection';

// The "File comments" section under a file's header (Issue #801, docs/design.md
// §16 "ファイル単位のコメント"). `FileDiffSection` is a story here only for this
// section and the header's "Comment on this file" button; the diff body below
// them is seeded from `DIFF_ROWS`.
const PATH = 'web/src/components/Toast/ToastStack.tsx';
const SESSION_ID = SESSION_INFO.id;

const ENTRY: FileEntry = {
  path: PATH,
  kind: { type: 'modified' },
  added: 2,
  removed: 1,
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
  generated: false,
  viewed_pattern: false,
  auto_viewed: false,
  too_large: false,
};

const DIFF: FileDiff = {
  rows: DIFF_ROWS,
  added: 2,
  removed: 1,
  binary: false,
  too_large: false,
  head_sha: SESSION_INFO.head_sha,
  decls: null,
  decls_unavailable: null,
} as FileDiff;

const fileThread = (id: string, over: Partial<FileThread>, comments: FileThread['comments']): FileThread => ({
  id,
  path: PATH,
  subject: 'file',
  side: null,
  line: null,
  start_line: null,
  original_line: null,
  outdated: false,
  resolved: false,
  resolved_by: null,
  can_resolve: true,
  comments,
  ...over,
});

const THREADS: FileThread[] = [
  // Published, with a reply, resolved: folded to "Resolved by ..." by default.
  fileThread('F1', { resolved: true, resolved_by: 'mika-dev' }, [
    threadComment('F1-1', REVIEWER, 'This file should live next to `Toast.tsx`.', '<p>This file should live next to <code>Toast.tsx</code>.</p>'),
    threadComment('F1-2', ME, 'Moved in the next commit.', '<p>Moved in the next commit.</p>', { created_at: '2026-10-01T16:30:00Z' }),
  ]),
  // The file left the PR's diff once: it stays here, marked Outdated.
  fileThread('F2', { outdated: true }, [
    threadComment('F2-1', REVIEWER, 'Please add a header comment explaining the stack.', '<p>Please add a header comment explaining the stack.</p>'),
  ]),
  // The viewer's own pending comment.
  fileThread('F3', {}, [
    threadComment('F3-1', ME, 'Split this file before it grows further.', '<p>Split this file before it grows further.</p>', { pending: true, mine: true }),
  ]),
];

const threadsInfo = (threads: FileThread[]): ThreadsInfo => ({ head_sha: SESSION_INFO.head_sha, last_review_at: null, poll_interval_secs: 0, threads });
const seeds = (threads: FileThread[], path = PATH, diff: FileDiff = DIFF) =>
  [
    [keys.threads(SESSION_ID), threadsInfo(threads.map((t) => ({ ...t, path })))],
    [keys.fileDiff(SESSION_ID, path), diff],
  ] as const;

function Section({ entry }: { entry: FileEntry }) {
  const scrollElRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={scrollElRef} style={{ width: 900, maxHeight: 640, overflow: 'auto', margin: 16, color: 'var(--text)' }}>
      <FileDiffSection
        sessionId={SESSION_ID}
        entry={entry}
        scrollElRef={scrollElRef}
        contentRef={contentRef}
        isPullRequest
        questionsAllowed
        commentsHeld={false}
        sessionHeadSha={SESSION_INFO.head_sha}
        repo={null}
        baseSha={SESSION_INFO.merge_base_sha}
      />
    </div>
  );
}

const meta = {
  title: 'DiffView/FileDiffSection file comments',
  component: Section,
  args: { entry: ENTRY },
  argTypes: { entry: { control: false } },
  decorators: [withEmptySearch],
  parameters: { queryData: seeds(THREADS) },
} satisfies Meta<typeof Section>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Two published threads (one resolved with a reply, one marked Outdated) and the viewer's own pending one, right under the header. */
export const FileComments: Story = {};
/** No file threads yet: the header's "Comment on this file" button is the way in. */
export const CommentOnThisFileButton: Story = { parameters: { queryData: seeds([]) } };
/** The button was pressed: the file draft's editor at the end of the section, with no Question tab and no Suggest change. */
export const FileDraft: Story = {
  parameters: { queryData: seeds(THREADS.slice(0, 1)) },
  play: async ({ canvasElement }) => {
    const button = await waitFor(() => within(canvasElement).getByRole('button', { name: 'Comment on this file' }));
    await userEvent.click(button);
  },
};
/** A file whose diff is not shown (too large) can still carry file comments. */
export const TooLarge: Story = {
  args: { entry: { ...ENTRY, path: 'web/src/api/generated.ts', too_large: true, added: 0, removed: 0 } },
  parameters: { queryData: seeds(THREADS, 'web/src/api/generated.ts', { ...DIFF, rows: [], too_large: true } as FileDiff) },
};
/** So can an image, which has no lines to comment on. The picture's frame has no API behind it here, so it is drawn as a failed load; what to look at is the File comments section. */
export const Image: Story = {
  args: {
    entry: {
      ...ENTRY,
      path: 'docs/logo/logo.png',
      added: 0,
      removed: 0,
      image: { base_bytes: 12400, head_bytes: 15800, too_large: false, lfs: false },
    },
  },
  parameters: {
    queryData: seeds(THREADS.slice(2), 'docs/logo/logo.png', {
      ...DIFF,
      rows: [],
      binary: true,
      image: { base_bytes: 12400, head_bytes: 15800, too_large: false, lfs: false },
    } as FileDiff),
  },
};
