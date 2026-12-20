import type { Meta, StoryObj } from '@storybook/react-vite';
import { createRef } from 'react';
import { userEvent, within } from 'storybook/test';

import { keys } from '../../api/queries';
import { inFooterRow } from '../../../.storybook/decorators';
import { OTHER_REPO, REPO, SESSION_PR } from '../../../.storybook/fixtures';
import type { DevelopStatusEntry, SessionRecord } from '../../api/types';
import { DevelopBellChip } from './DevelopBellChip';

const worktree = (id: number, repoId: number, dir: string, branch: string): SessionRecord => ({
  ...SESSION_PR,
  id,
  repo_id: repoId,
  kind: { type: 'local_branch', name: branch },
  title: null,
  worktree_path: `/Users/me/serpiff/workspaces/${dir}`,
  worktree_mode: 'develop',
  develop: true,
  branch_pr: null,
});

const SESSIONS = [
  worktree(1, 1, 'serpiff/fix-login', 'noi/fix-login'),
  worktree(2, 1, 'serpiff/i55-callers', 'noi/i55-callers'),
  worktree(3, 2, 'orca/demo-x', 'demo-x'),
];

const entry = (session_id: number, chat_id: number, claude: DevelopStatusEntry['claude'], title = ''): DevelopStatusEntry => ({
  session_id,
  chat_id,
  title,
  claude,
  removing: false,
});

const open = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
  await userEvent.click(within(canvasElement).getByRole('button', { name: /Develop chats waiting/ }));
};

const seeds = (status: DevelopStatusEntry[]) => [
  [keys.sessions(), SESSIONS],
  [keys.repos(), [REPO, OTHER_REPO]],
  [keys.developStatus(), status],
] as const;

const meta = {
  title: 'DiffView/DevelopBellChip',
  component: DevelopBellChip,
  args: { diffPaneRef: createRef<HTMLElement>() },
  argTypes: { diffPaneRef: { control: false } },
  parameters: {
    layout: 'fullscreen',
    queryData: seeds([entry(1, 11, 'done'), entry(2, 21, 'permission'), entry(3, 31, 'done'), entry(3, 32, 'busy')]),
  },
  decorators: [inFooterRow],
} satisfies Meta<typeof DevelopBellChip>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Counts the Develop chats that finished or wait for a permission (Issue #1331, docs/design.md §59). */
export const Closed: Story = {};
/** The list opens upward from the footer; permission first. */
export const Open: Story = { play: open };
/** Nothing waits (a chat is busy or idle): the grey `🔔 0`, still, opens nothing. */
export const Empty: Story = { parameters: { queryData: seeds([entry(1, 11, 'busy'), entry(2, 21, 'idle')]) } };
/** A worktree with 2 chats or more: the row names the chat after the worktree. */
export const TwoChatsInAWorktree: Story = {
  parameters: { queryData: seeds([entry(1, 11, 'idle', 'Fix the login redirect'), entry(1, 12, 'permission', ''), entry(2, 21, 'done')]) },
  play: open,
};
