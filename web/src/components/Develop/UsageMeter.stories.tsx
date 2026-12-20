import type { Meta, StoryObj } from '@storybook/react-vite';

import { UsageMeter } from './UsageMeter';

// docs/design.md §60 「画面」: the bar of one usage window, at each level.
const meta = {
  title: 'Develop/UsageMeter',
  component: UsageMeter,
  args: { label: '5h usage', percent: 12, level: 'normal' },
  decorators: [
    (Story) => (
      <div style={{ padding: 16, color: 'var(--text-muted)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof UsageMeter>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Normal: Story = {};
/** 80% or more, or `allowed_warning`. */
export const Warn: Story = { args: { percent: 83, level: 'warn' } };
/** `rejected`. */
export const Danger: Story = { args: { percent: 100, level: 'danger' } };
export const Empty: Story = { args: { percent: 0 } };
