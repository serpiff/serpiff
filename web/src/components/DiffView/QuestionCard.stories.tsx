import type { Meta, StoryObj } from '@storybook/react-vite';

import { keys } from '../../api/queries';
import type { QuestionThread } from '../../api/types';
import { QUESTIONS_IDLE, SESSION_INFO, question, questionTurn } from '../../../.storybook/fixtures';
import { QuestionCard } from './QuestionCard';

/** Seeds the questions the card reads (`running_turn_id`): idle unless a turn of `thread` is running. */
function seeds(thread: QuestionThread): [readonly unknown[], unknown][] {
  const running = thread.turns.find((t) => t.status === 'running');
  return [[keys.questions(SESSION_INFO.id), { ...QUESTIONS_IDLE, running_turn_id: running?.id ?? null, threads: [thread] }]];
}

const DONE = question(1);

const meta = {
  title: 'DiffView/QuestionCard',
  component: QuestionCard,
  args: { sessionId: SESSION_INFO.id, thread: DONE, sideMark: undefined },
  argTypes: { sessionId: { control: false }, thread: { control: false } },
  parameters: { queryData: seeds(DONE) },
  decorators: [
    (Story) => (
      <div style={{ width: 560, margin: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof QuestionCard>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A done answer: the Copy icon at the top right of the turn and of the card. */
export const Done: Story = {};

const RUNNING = question(2, {
  turns: [questionTurn(21, { status: 'running', answer: null, answer_html: null, finished_at: null })],
});
/** The turn is being answered: Answering… with Cancel, and Ask is disabled. */
export const Running: Story = { args: { thread: RUNNING }, parameters: { queryData: seeds(RUNNING) } };

const FAILED = question(3, {
  turns: [
    questionTurn(31, {
      status: 'failed',
      answer: null,
      answer_html: null,
      error: 'claude exited with status 1: not logged in',
    }),
  ],
});
export const Failed: Story = { args: { thread: FAILED }, parameters: { queryData: seeds(FAILED) } };

const CANCELED = question(4, { turns: [questionTurn(41, { status: 'canceled', answer: null, answer_html: null })] });
export const Canceled: Story = { args: { thread: CANCELED }, parameters: { queryData: seeds(CANCELED) } };

const MULTI = question(5, {
  start_line: 17,
  turns: [
    questionTurn(51, { question: 'What does this block do?', answer: 'It clears the queue.', answer_html: '<p>It clears the queue.</p>' }),
    questionTurn(52, { question: 'Is it safe to call twice?', model: 'sonnet' }),
    questionTurn(53, { question: 'And from a worker?', status: 'failed', answer: null, answer_html: null, error: 'timed out after 120s' }),
  ],
});
/** A range, several turns (one on Sonnet, one failed). */
export const MultipleTurns: Story = { args: { thread: MULTI }, parameters: { queryData: seeds(MULTI) } };

const LINK = question(6, {
  turns: [
    questionTurn(61, {
      answer: 'See [the docs](https://example.com/docs).',
      answer_html: '<p>See <span class="suggestion-link">the docs (https://example.com/docs)</span>.</p>',
      contains_link: true,
    }),
  ],
});
/** The answer mentions a URL: the "Contains link" chip, as on a suggestion. */
export const ContainsLink: Story = { args: { thread: LINK }, parameters: { queryData: seeds(LINK) } };

const BASE = question(7, { side: 'left', line: 19 });
export const BaseSide: Story = { args: { thread: BASE, sideMark: 'base' }, parameters: { queryData: seeds(BASE) } };

const POST = { enabled: true, held: false };
/** `Post as comment` (the speech bubble with a plus, left of Copy): opens a comment draft with the Q / A. */
export const PostAsComment: Story = { args: { post: POST } };
/** The head is held: the button is disabled, the reason is its title. */
export const PostAsCommentHeld: Story = { args: { post: { enabled: false, held: true } } };
/** No answer to post yet (a turn is running): disabled with the reason. */
export const PostAsCommentRunning: Story = { args: { thread: RUNNING, post: POST }, parameters: { queryData: seeds(RUNNING) } };
