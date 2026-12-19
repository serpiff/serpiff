import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { ChangesSwitch } from './ChangesSwitch';

// docs/design.md §69 「入口」: the Develop header's Changes toggle, the same one small button as Review's Commits toggle.
const meta = {
  title: 'Develop/ChangesSwitch',
  component: ChangesSwitch,
  args: { open: false, count: 12, onToggle: fn() },
  decorators: [
    (Story) => (
      <div style={{ padding: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof ChangesSwitch>;

export default meta;
type Story = StoryObj<typeof meta>;

export const WithCount: Story = {};
/** The changes replace the chat: pressed. */
export const Pressed: Story = { args: { open: true } };
/** Nothing has been snapshotted yet: no number. */
export const NoCount: Story = { args: { count: undefined } };
export const NoFiles: Story = { args: { count: 0 } };
