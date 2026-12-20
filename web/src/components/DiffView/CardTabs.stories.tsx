import type { Meta, StoryObj } from '@storybook/react-vite';

import { useAppStore } from '../../store';
import { CardTabs } from './CardTabs';
import styles from './Comment.module.css';

const meta = {
  title: 'DiffView/CardTabs',
  component: CardTabs,
  args: {
    tabKey: 'story',
    commentCount: 2,
    questionCount: 1,
    comments: (
      <>
        <div className={styles.card}>The first comment thread</div>
        <div className={styles.card}>The second comment thread</div>
      </>
    ),
    questions: <div className={`${styles.card} ${styles.questionCard}`}>The question thread</div>,
  },
  argTypes: { comments: { control: false }, questions: { control: false } },
  beforeEach: () => {
    useAppStore.setState({ cardTabs: {}, commentDraft: null });
  },
  decorators: [
    (Story) => (
      <div style={{ width: 560, margin: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof CardTabs>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A line with comment and question threads: one card, `Comments <N>` / `✦ Questions <N>` on top, Comments first. */
export const Both: Story = {};
/** Questions chosen: the card's left rule turns `--ai`. */
export const QuestionsChosen: Story = {
  beforeEach: () => {
    useAppStore.getState().setCardTab('story', 'question');
  },
};
/** Only one kind: no tabs, the thread's own card. */
export const OnlyQuestions: Story = { args: { commentCount: 0 } };

const newDraft = { path: 'a.go', anchor: { side: 'right' as const, line: 12, startLine: null }, commentTab: true, modes: { comment: true, question: true, held: false } };
/** A place with questions only: both tabs, Questions first. Choosing the empty Comments tab opens a comment draft there. */
export const OnlyQuestionsWithTabs: Story = { args: { commentCount: 0, newDraft } };
/** Comments only: choosing the empty Questions tab opens a question draft there. */
export const OnlyCommentsWithTabs: Story = {
  args: { questionCount: 0, newDraft },
  beforeEach: () => {
    useAppStore.getState().setCardTab('story', 'question');
  },
};
/** The head is held: the empty Comments tab opens no draft and says why in one line. */
export const CommentsHeld: Story = {
  args: { commentCount: 0, newDraft: { ...newDraft, modes: { comment: false, question: true, held: true } } },
  beforeEach: () => {
    useAppStore.getState().setCardTab('story', 'comment');
  },
};

const draftEditor = (
  <div className={styles.bareEditor}>
    <div className={styles.chead}>
      <span className={styles.pos}>R12</span>
    </div>
    <textarea className={styles.textarea} defaultValue="A comment being written" />
  </div>
);
/** A comment draft open on the Comments tab: the editor sits under the threads, frameless, with no Comment / Question tabs of its own. */
export const DraftInComments: Story = { args: { newDraft, editor: draftEditor }, beforeEach: () => { useAppStore.getState().openCommentDraft('a.go', 'right', 12, { mode: 'comment' }); } };
/** A question draft open on a side with no threads: the editor takes the place of the Ask button. */
export const DraftInEmptyQuestions: Story = {
  args: { questionCount: 0, newDraft, editor: draftEditor },
  beforeEach: () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 12, { mode: 'question' });
  },
};
