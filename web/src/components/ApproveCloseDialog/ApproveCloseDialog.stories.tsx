import type { Meta, StoryObj } from '@storybook/react-vite';

import { keys } from '../../api/queries';
import { SESSION_INFO } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { ApproveCloseDialog } from './ApproveCloseDialog';

const SESSION_ID = SESSION_INFO.id;

const meta = {
  title: 'Components/ApproveCloseDialog',
  component: ApproveCloseDialog,
  parameters: { layout: 'fullscreen', queryData: [[keys.session(SESSION_ID), SESSION_INFO]] },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSION_ID, approveCloseOpenFor: SESSION_ID });
  },
} satisfies Meta<typeof ApproveCloseDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A managed worktree: the checkbox carries the note that the worktree goes too. */
export const Managed: Story = {};

/** An external worktree is left alone, so there is no note. */
export const External: Story = {
  parameters: { queryData: [[keys.session(SESSION_ID), { ...SESSION_INFO, worktree_mode: 'external' }]] },
};
