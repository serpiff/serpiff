import type { Meta, StoryObj } from '@storybook/react-vite';

import { Caret } from './Caret';
import { Chevron } from './Chevron';

// `Chevron` (tree / section disclosure) and `Caret` (dropdown) live in the
// same directory; they share one story file.

const meta = {
  title: 'Components/Chevron',
  component: Chevron,
  args: { open: false, size: 16 },
  argTypes: { size: { control: { type: 'range', min: 8, max: 48, step: 1 } } },
  decorators: [
    (Story) => (
      <div style={{ padding: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof Chevron>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Collapsed: Story = { args: { open: false } };
export const Expanded: Story = { args: { open: true } };

/** `Caret` (a dropdown marker) has no `open` state. */
export const CaretDropdown: Story = {
  argTypes: { open: { table: { disable: true } } },
  render: (args) => <Caret size={args.size} />,
};
