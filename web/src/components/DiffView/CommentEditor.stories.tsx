import type { Meta, StoryObj } from '@storybook/react-vite';

import { DIFF_ROWS, SESSION_INFO, THREAD } from '../../../.storybook/fixtures';
import { draftPositionLabel } from '../../lib/comments';
import type { CommentModes } from '../../lib/questions';
import { translator } from '../../i18n';
import { draftLineFoldedHint, draftLineGoneHint } from '../../lib/draftHints';
import { useAppStore } from '../../store';
import { CommentEditor } from './CommentEditor';

const PATH = THREAD.path;
/** What the diff offers on a pull request: both tabs (Ask sends this head). */
const BOTH_TABS: CommentModes = { comment: true, question: true, held: false };

const meta = {
  title: 'DiffView/CommentEditor',
  component: CommentEditor,
  args: {
    sessionId: SESSION_INFO.id,
    position: draftPositionLabel('right', 20, null),
    side: 'right',
    placement: 'inline',
    rows: DIFF_ROWS,
    showRangeHint: false,
  },
  argTypes: { sessionId: { control: false }, rows: { control: false }, disabledHint: { control: false }, infoHint: { control: false } },
  beforeEach: () => {
    useAppStore.getState().openCommentDraft(PATH, 'right', 20);
  },
  decorators: [
    (Story) => (
      <div style={{ width: 560, margin: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof CommentEditor>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A new comment on an added head line: the "Suggest change" button is offered. */
export const NewComment: Story = {};
export const WithText: Story = {
  beforeEach: () => {
    useAppStore.getState().closeCommentDraft();
    useAppStore.getState().openCommentDraft(PATH, 'right', 20, { text: 'Should this be reset on unmount?' });
  },
};
/** The draft belongs to the base side: no suggestion (only head lines can be changed). */
export const BaseSide: Story = {
  args: { position: draftPositionLabel('left', 19, null), side: 'left' },
  beforeEach: () => {
    useAppStore.getState().closeCommentDraft();
    useAppStore.getState().openCommentDraft(PATH, 'left', 19);
  },
};
export const MultiLineRange: Story = {
  args: { position: draftPositionLabel('right', 21, 19), showRangeHint: true },
  beforeEach: () => {
    useAppStore.getState().closeCommentDraft();
    useAppStore.getState().openCommentDraft(PATH, 'right', 21, { startLine: 19 });
  },
};
export const TailPlacement: Story = { args: { placement: 'tail' } };
export const WithSideMark: Story = { args: { placement: 'tail', sideMark: 'head' } };
/** A reply inside a thread card: `bare`, no position of its own, the thread's position for the suggestion. */
export const Reply: Story = {
  args: { bare: true, position: undefined, side: undefined, placement: undefined, threadPosition: THREAD, headMatches: true },
  beforeEach: () => {
    useAppStore.getState().closeCommentDraft();
    useAppStore.getState().openReplyDraft(THREAD.id, PATH, 'right', 20);
  },
};
// The two notes below are only ever passed for a draft in a file's tail block (`FileDiffSection`).
/** The line is no longer in the diff: Submit is disabled. */
export const LineGone: Story = {
  args: { placement: 'tail', disabledHint: draftLineGoneHint(translator('en')) },
  beforeEach: () => {
    useAppStore.getState().closeCommentDraft();
    useAppStore.getState().openCommentDraft(PATH, 'right', 20, { text: 'Should this be reset on unmount?' });
  },
};
/** The line is folded: the comment still goes to it. */
export const LineFolded: Story = { args: { placement: 'tail', infoHint: draftLineFoldedHint(false, 20, translator('en')) } };
/** The same, in the rendered Markdown view. */
export const LineNotInRenderedView: Story = { args: { placement: 'tail', infoHint: draftLineFoldedHint(true, 20, translator('en')) } };
/** The diff was refreshed while the draft was open and it has text. */
export const RefreshedWhileOpen: Story = {
  beforeEach: () => {
    const s = useAppStore.getState();
    s.closeCommentDraft();
    s.openCommentDraft(PATH, 'right', 20, { text: 'Should this be reset on unmount?' });
    s.markCommentDraftRefreshed();
  },
};

// Issue #774 (docs/design.md §41): the `Comment` / `✦ Question` tabs of a NEW draft.
/** Both tabs, on the Comment tab. */
export const WithTabs: Story = { args: { modes: BOTH_TABS } };
/** The Question tab: placeholder, the model picker and `Ask`. The text is the same as the Comment tab's. */
export const QuestionTab: Story = {
  args: { modes: BOTH_TABS },
  beforeEach: () => {
    const s = useAppStore.getState();
    s.closeCommentDraft();
    s.openCommentDraft(PATH, 'right', 20, { text: 'Why is this guarded by `patched`?', mode: 'question' });
  },
};
/** A local branch (or a held head): only the Question tab. */
export const QuestionOnly: Story = {
  args: { modes: { ...BOTH_TABS, comment: false } },
  beforeEach: () => {
    const s = useAppStore.getState();
    s.closeCommentDraft();
    s.openCommentDraft(PATH, 'right', 20, { mode: 'question' });
  },
};
/** Issue #1417: a held head (the pull request has new commits): the reason names Refresh. */
export const CommentHeld: Story = {
  args: { modes: { ...BOTH_TABS, comment: false, held: true } },
  beforeEach: () => {
    const s = useAppStore.getState();
    s.closeCommentDraft();
    s.openCommentDraft(PATH, 'right', 20, { text: 'A comment I wrote', mode: 'comment' });
  },
};
/** A NEW file comment draft on a held head: only closing it is left. */
export const FileCommentHeld: Story = {
  args: { bare: true, position: undefined, side: undefined, placement: undefined, modes: { comment: false, question: false, held: true } },
  beforeEach: () => {
    const s = useAppStore.getState();
    s.closeCommentDraft();
    s.openFileCommentDraft(PATH);
    s.setCommentDraftText('A comment on the file');
  },
};
/** A range across two hunks cannot be asked about: Ask is disabled with the reason. */
export const QuestionAcrossHunks: Story = {
  args: {
    modes: BOTH_TABS,
    position: draftPositionLabel('right', 90, 20),
    rows: [
      ...DIFF_ROWS,
      ...Array.from({ length: 12 }, (_, i) => ({
        left: { number: 40 + i, text: `  filler ${i}` },
        right: { number: 41 + i, text: `  filler ${i}` },
        kind: 'context' as const,
      })),
      { left: null, right: { number: 90, text: '  added = true;' }, kind: 'added' as const },
    ],
  },
  beforeEach: () => {
    const s = useAppStore.getState();
    s.closeCommentDraft();
    s.openCommentDraft(PATH, 'right', 90, { startLine: 20, text: 'What changed here?', mode: 'question' });
  },
};
