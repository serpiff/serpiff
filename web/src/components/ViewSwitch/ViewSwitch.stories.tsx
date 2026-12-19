import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { ViewSwitch } from './ViewSwitch';

const meta = {
  title: 'ViewSwitch/ViewSwitch',
  component: ViewSwitch,
  args: { view: 'changes', commitCount: 4, onChange: fn() },
  decorators: [
    (Story) => (
      <div style={{ padding: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof ViewSwitch>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Changes: Story = {};
export const Commits: Story = { args: { view: 'commits' } };
/** Before the commit list has loaded there is no count yet. */
export const CountNotLoaded: Story = { args: { commitCount: undefined } };
export const ManyCommits: Story = { args: { view: 'commits', commitCount: 128 } };
