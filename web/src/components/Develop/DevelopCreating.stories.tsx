import type { Meta, StoryObj } from '@storybook/react-vite';

import { DevelopCreating } from './DevelopCreating';

// docs/design.md §59 「作成を裏で進める」: the middle while the chosen row is a worktree being made.
const meta = {
  title: 'Develop/DevelopCreating',
  component: DevelopCreating,
  args: { name: 'noi-fix-login' },
  parameters: { layout: 'fullscreen' },
  decorators: [
    (Story) => (
      <div style={{ display: 'flex', width: 640, height: 280, border: '1px solid var(--border)', color: 'var(--text)', fontFamily: 'var(--font-sans)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof DevelopCreating>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

/** A name longer than the middle is cut with `…`. */
export const LongName: Story = { args: { name: 'noi-a-very-long-worktree-name-that-does-not-fit-in-the-middle-of-the-screen-at-all-really' } };
