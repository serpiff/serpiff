import type { Meta, StoryObj } from '@storybook/react-vite';

import { RunSpinner } from './RunSpinner';

const meta = {
  title: 'Components/RunSpinner',
  component: RunSpinner,
  args: { size: 12 },
  argTypes: { size: { control: { type: 'range', min: 8, max: 48, step: 1 } } },
  decorators: [
    (Story) => (
      <div style={{ padding: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof RunSpinner>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Large: Story = { args: { size: 32 } };
