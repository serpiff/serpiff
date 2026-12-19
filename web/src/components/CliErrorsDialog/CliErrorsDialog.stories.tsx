import type { Meta, StoryObj } from '@storybook/react-vite';

import { useAppStore } from '../../store';
import { CliErrorsDialog } from './CliErrorsDialog';

const meta = {
  title: 'Components/CliErrorsDialog',
  component: CliErrorsDialog,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof CliErrorsDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const One: Story = {
  beforeEach: () => {
    useAppStore.setState({
      cliErrors: [
        {
          target: '~/orca/workspaces/serpiff/i435-orca',
          message: 'The worktree is not on a branch (detached HEAD).',
        },
      ],
    });
    return () => useAppStore.setState({ cliErrors: [] });
  },
};

export const Several: Story = {
  beforeEach: () => {
    useAppStore.setState({
      cliErrors: [
        {
          target: '~/orca/workspaces/serpiff/i435-orca',
          message: 'The worktree is not on a branch (detached HEAD).',
        },
        { target: 'noi/missing-branch', message: 'No branch named noi/missing-branch in o/r.' },
      ],
    });
    return () => useAppStore.setState({ cliErrors: [] });
  },
};
