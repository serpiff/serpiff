import type { Meta, StoryObj } from '@storybook/react-vite';

import type { ChatResume } from '../../api/chatResumes';
import { QuitResumeDialog } from './QuitResumeDialog';

// Presentational: `QuitResume` owns when it opens (docs/design.md §67 「Quit のあとの再開」).
const chats: ChatResume[] = [
  { chat_id: 1, session_id: 10, bot_id: null, repo: 'noi/serpiff', session_name: 'i55-callers', title: '呼び出し元の一覧を足す', state: 'answering', created_at: '2026-11-20T09:03:00.000Z' },
  { chat_id: 2, session_id: 11, bot_id: null, repo: 'noi/serpiff', session_name: '#1249 Add a review helper', title: 'レビューの相談', state: 'permission', created_at: '2026-11-20T09:03:10.000Z' },
  { chat_id: 3, session_id: 12, bot_id: null, repo: 'noi/serpiff', session_name: 'i1262-quit-resume', title: null, state: 'tasks', created_at: '2026-11-20T09:03:20.000Z' },
  { chat_id: 4, session_id: null, bot_id: 1, repo: '', session_name: 'Daily digest', title: null, state: 'answering', created_at: '2026-11-20T09:03:30.000Z' },
];

const meta = {
  title: 'Components/QuitResumeDialog',
  component: QuitResumeDialog,
  parameters: { layout: 'fullscreen' },
  args: { chats, busy: false, error: null, onAnswer: () => {} },
} satisfies Meta<typeof QuitResumeDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Three chats, one per state, all checked. */
export const Three: Story = {};

/** One chat. */
export const One: Story = { args: { chats: chats.slice(0, 1) } };

/** The answer is being sent. */
export const Sending: Story = { args: { busy: true } };

/** The answer failed: the dialog stays for another try. */
export const Failed: Story = { args: { error: 'Couldn\'t resume the chats (network error)' } };
