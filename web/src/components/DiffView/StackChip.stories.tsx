import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { useAppStore } from '../../store';
import { StackChip } from './StackChip';

const meta = {
  title: 'DiffView/StackChip',
  component: StackChip,
  args: { position: 2, size: 3, open: false, onClick: fn() },
  decorators: [
    (Story) => (
      <div style={{ padding: 16 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof StackChip>;

export default meta;
type Story = StoryObj<typeof meta>;

/** `≣ 2/3`; its name is `Stack: 2 of 3`. */
export const Closed: Story = {};
/** The popover is open. */
export const Open: Story = { args: { open: true } };
/** A move from the popover is going on, or the opened session's first read: a spinner for the `≣`, named `Stack: 2 of 3 (Switching…)`. */
export const Loading: Story = { args: { loading: 'Switching…' } };
/** The creation of a session, named `Stack: 2 of 3 (Creating a session…)`. */
export const Creating: Story = { args: { loading: 'Creating a session…' } };
/** Two digits on both sides. */
export const Large: Story = { args: { position: 12, size: 15 } };
/** `スタック: 3段中2段目`. */
export const Japanese: Story = {
  beforeEach: () => {
    useAppStore.setState({ language: 'ja' });
    return () => useAppStore.setState({ language: 'en' });
  },
};
