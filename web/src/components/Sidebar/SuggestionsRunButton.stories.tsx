import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { SuggestionsRunButton } from './SuggestionsRunButton';

const meta = {
  title: 'Sidebar/SuggestionsRunButton',
  component: SuggestionsRunButton,
  args: { running: false, onOpenDialog: fn() },
  decorators: [
    (Story) => (
      <div style={{ padding: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof SuggestionsRunButton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Idle: Story = {};
/** A light circles the border while a run is in progress. */
export const Running: Story = { args: { running: true } };
