import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, within } from 'storybook/test';

import { keys } from '../../api/queries';
import type { QuestionsResponse } from '../../api/types';
import {
  BRANCH_INFO,
  FILES,
  QUESTIONS_DONE,
  QUESTIONS_IDLE,
  SESSION_INFO,
  question,
  questionTurn,
} from '../../../.storybook/fixtures';
import { inSidebar } from '../../../.storybook/decorators';
import { QuestionsPanel } from './QuestionsPanel';

const SESSION_ID = SESSION_INFO.id;
const OLD_SHA = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d';
const OLDER_SHA = '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432';

function seeds(questions: QuestionsResponse) {
  return [
    [keys.session(SESSION_ID), SESSION_INFO],
    [keys.files(SESSION_ID), FILES],
    [keys.questions(SESSION_ID), questions],
  ] as const;
}

const meta = {
  title: 'Sidebar/QuestionsPanel',
  component: QuestionsPanel,
  args: { sessionId: SESSION_ID },
  argTypes: { sessionId: { control: false } },
  parameters: { queryData: seeds(QUESTIONS_DONE) },
  decorators: [inSidebar(340, 520)],
} satisfies Meta<typeof QuestionsPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

/** One answered thread and one with its second question running, in the diff's file order. */
export const Default: Story = {};
export const Empty: Story = { parameters: { queryData: seeds(QUESTIONS_IDLE) } };
/** A failed last turn reads `Failed`; more turns read `N turns`. */
export const Failed: Story = {
  parameters: {
    queryData: seeds({
      running_turn_id: null,
      threads: [
        question(1, { turns: [questionTurn(11, { status: 'failed', answer: null, answer_html: null, error: 'claude exited with status 1' })] }),
        question(2, { line: 31, turns: [questionTurn(21), questionTurn(22), questionTurn(23)] }),
      ],
    }),
  },
};

const WITH_OLDER: QuestionsResponse = {
  running_turn_id: null,
  threads: [
    question(1, { head_sha: OLDER_SHA, line: 8 }),
    question(2, { head_sha: OLD_SHA, line: 14 }),
    question(3, { head_sha: OLD_SHA, line: 31 }),
    question(4),
  ],
};
/** Threads asked at another commit sit under "at <sha7>" and cannot be continued. */
export const OlderCommits: Story = { parameters: { queryData: seeds(WITH_OLDER) } };
/** Choosing an older thread opens the exchange here, with no box for the next question. */
export const OlderCommitOpen: Story = {
  parameters: { queryData: seeds(WITH_OLDER) },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getAllByRole('button', { expanded: false })[0]!);
  },
};
/** A local branch has no pull request to post to, but questions work the same. */
export const LocalBranch: Story = {
  args: { sessionId: BRANCH_INFO.id },
  parameters: {
    queryData: [
      [keys.session(BRANCH_INFO.id), BRANCH_INFO],
      [keys.files(BRANCH_INFO.id), FILES],
      [keys.questions(BRANCH_INFO.id), QUESTIONS_DONE],
    ],
  },
};
