import type { Meta, StoryObj } from '@storybook/react-vite';

import { keys } from '../../api/queries';
import { CONVERSATION, FILES, SESSION_INFO } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { ConversationDialog } from './ConversationDialog';

const meta = {
  title: 'Sidebar/ConversationDialog',
  component: ConversationDialog,
  args: { sessionId: SESSION_INFO.id },
  argTypes: { sessionId: { control: false } },
  parameters: {
    layout: 'fullscreen',
    queryData: [
      [keys.session(SESSION_INFO.id), SESSION_INFO],
      [keys.conversation(SESSION_INFO.id), CONVERSATION],
      [keys.files(SESSION_INFO.id), FILES],
      [keys.threads(SESSION_INFO.id), { head_sha: SESSION_INFO.head_sha, last_review_at: null, threads: [], poll_interval_secs: 0 }],
    ],
  },
  beforeEach: () => {
    useAppStore.setState({ conversationDialogOpen: true });
  },
} satisfies Meta<typeof ConversationDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Open: Story = {};
export const Loading: Story = {
  parameters: { queryData: [[keys.session(SESSION_INFO.id), SESSION_INFO]] },
};
