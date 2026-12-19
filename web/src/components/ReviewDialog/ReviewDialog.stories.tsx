import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, waitFor, within } from 'storybook/test';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { DiffRow, FileDiff, FileEntry, FileThread, ReviewInfo, LineThread, ThreadsInfo } from '../../api/types';
import {
  FILES,
  ME,
  SESSION_INFO,
  SETTINGS,
  threadComment,
} from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { ReviewDialog } from './ReviewDialog';

const SESSION_ID = SESSION_INFO.id;

const REVIEW: ReviewInfo = {
  head_sha: SESSION_INFO.head_sha,
  head_matches: true,
  author: 'mika-dev',
  viewer: 'noi',
  own_pull_request: false,
  latest: null,
  pending: null,
};

function seeds(
  review: ReviewInfo | Error | undefined,
  files: FileEntry[] = FILES,
  extra: readonly (readonly [readonly unknown[], unknown])[] = [],
) {
  return [
    ...extra,
    [keys.session(SESSION_ID), SESSION_INFO],
    [keys.files(SESSION_ID), files],
    [keys.settings(), SETTINGS],
    ...(review ? [[keys.review(SESSION_ID), review] as const] : []),
  ] as const;
}

const meta = {
  title: 'Components/ReviewDialog',
  component: ReviewDialog,
  parameters: { layout: 'fullscreen', queryData: seeds(REVIEW) },
  beforeEach: () => {
    useAppStore.setState({ reviewOpen: true, selectedSessionId: SESSION_ID });
  },
} satisfies Meta<typeof ReviewDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Some files are still unviewed: a warning, but submitting stays possible. */
export const Default: Story = {};
export const AllFilesViewed: Story = {
  parameters: { queryData: seeds(REVIEW, FILES.map((f) => ({ ...f, viewed: true }))) },
};
/** Waiting for the pull request's review state from GitHub. */
export const Loading: Story = { parameters: { queryData: seeds(undefined) } };
export const LoadFailed: Story = {
  parameters: { queryData: seeds(new ApiError(502, 'GitHub returned 502 Bad Gateway')) },
};
/** Commits landed on GitHub after this session's head: submit is disabled. */
export const HeadMoved: Story = { parameters: { queryData: seeds({ ...REVIEW, head_matches: false }) } };
export const PendingReview: Story = {
  parameters: { queryData: seeds({ ...REVIEW, pending: { comment_count: 3 } }) },
};
/** GitHub does not allow approving or requesting changes on one's own pull request. */
export const OwnPullRequest: Story = {
  parameters: { queryData: seeds({ ...REVIEW, author: 'noi', own_pull_request: true }) },
};
/** An unsent line comment in the editor is not part of the review. */
export const UnsavedLineComment: Story = {
  parameters: { queryData: seeds(REVIEW) },
  beforeEach: () => {
    useAppStore.getState().openCommentDraft('web/.storybook/preview.tsx', 'right', 20, { text: 'This runs on every args change' });
  },
};
/** A drafted body, so Submit is enabled. */
export const DraftedBody: Story = {
  beforeEach: () => {
    useAppStore.setState({ reviewDrafts: { [SESSION_ID]: 'Looks good overall. One question about the QueryClient lifetime.' } });
  },
};

// The pending comments list (docs/design.md §16 "送信前の pending のコメントの一覧"):
// a new thread on a modified line, a range, a reply, and one that can't show an
// excerpt (outdated).
const TOAST = 'web/src/components/Toast/ToastStack.stories.tsx';
const rowsOf = (): DiffRow[] => [
  { left: { number: 17, text: '' }, right: { number: 17, text: '' }, kind: 'context' },
  { left: { number: 18, text: 'function keepInfoToastsUp() {' }, right: { number: 18, text: 'function keepInfoToastsUp() {' }, kind: 'context' },
  { left: { number: 19, text: '  if (patched) return;' }, right: { number: 19, text: '  if (patched) return () => {};' }, kind: 'modified' },
  { left: null, right: { number: 20, text: '  patched = true;' }, kind: 'added' },
  { left: { number: 20, text: '  window.setTimeout = () => 0;' }, right: null, kind: 'removed' },
  { left: { number: 21, text: '  const original = window.setTimeout;' }, right: { number: 21, text: '  const original = window.setTimeout;' }, kind: 'context' },
];
const DIFF: FileDiff = {
  rows: rowsOf(),
  added: 2,
  removed: 2,
  binary: false,
  too_large: false,
  head_sha: SESSION_INFO.head_sha,
  decls: null,
  decls_unavailable: null,
} as FileDiff;
const pendingThread = (id: string, over: Partial<LineThread>, body: string, html: string, reply = false): LineThread => ({
  id,
  path: TOAST,
  subject: 'line',
  side: 'right',
  line: 19,
  start_line: null,
  original_line: 19,
  outdated: false,
  resolved: false,
  resolved_by: null,
  can_resolve: true,
  comments: [
    ...(reply ? [threadComment(`${id}-0`, { login: 'mika-dev', avatar_url: '', bot: false }, 'Why?', '<p>Why?</p>')] : []),
    threadComment(`${id}-1`, ME, body, html, { pending: true }),
  ],
  ...over,
});
// A comment on the whole file (Issue #801): listed as "File", first in its file, with no excerpt.
const fileComment: FileThread = {
  id: 'p5',
  path: TOAST,
  subject: 'file',
  side: null,
  line: null,
  start_line: null,
  original_line: null,
  outdated: false,
  resolved: false,
  resolved_by: null,
  can_resolve: true,
  comments: [threadComment('p5-1', ME, 'Move this file next to Toast.tsx', '<p>Move this file next to Toast.tsx</p>', { pending: true })],
};
const THREADS: ThreadsInfo = {
  head_sha: SESSION_INFO.head_sha,
  last_review_at: null,
  poll_interval_secs: 0,
  threads: [
    pendingThread('p1', { line: 19 }, 'Return a no-op here', '<p>Return a no-op here</p>'),
    pendingThread('p2', { line: 20, start_line: 19 }, 'These two lines belong together', '<p>These two lines belong together</p>'),
    pendingThread('p3', { side: 'left', line: 20 }, 'Do we still need the override?', '<p>Do we still need the override?</p>', true),
    fileComment,
    pendingThread('p4', { path: 'web/package.json', line: null, original_line: 9, outdated: true }, 'Pin this version', '<p>Pin this version</p>'),
  ],
};
const listSeeds = [
  [keys.reviewThreads(SESSION_ID), THREADS],
  [keys.fileDiff(SESSION_ID, TOAST), DIFF],
] as const;

/** Folded by default: the heading has the count, and the count-only line is gone. */
export const PendingComments: Story = {
  parameters: { queryData: seeds({ ...REVIEW, pending: { comment_count: 5 } }, FILES, listSeeds) },
};
/** Opened: each card has the path and position, a one-column excerpt and the body. */
export const PendingCommentsOpen: Story = {
  parameters: PendingComments.parameters,
  play: async ({ canvasElement }) => {
    const toggle = await waitFor(() => within(canvasElement.ownerDocument.body).getByRole('button', { name: /Pending comments/ }));
    await userEvent.click(toggle);
  },
};
