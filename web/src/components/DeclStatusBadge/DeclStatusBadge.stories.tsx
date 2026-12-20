import type { Meta, StoryObj } from '@storybook/react-vite';

import { DeclStatusBadge } from './DeclStatusBadge';

const meta = {
  title: 'Components/DeclStatusBadge',
  component: DeclStatusBadge,
  args: { status: 'added', size: 'row' },
  argTypes: {
    status: { control: 'select', options: ['added', 'modified', 'deleted', 'unchanged'] },
    size: { control: 'inline-radio', options: ['row', 'tree'] },
  },
  decorators: [
    (Story) => (
      <div style={{ padding: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof DeclStatusBadge>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Added: Story = { args: { status: 'added' } };
export const Modified: Story = { args: { status: 'modified' } };
export const Deleted: Story = { args: { status: 'deleted' } };
/** Renders nothing: an unchanged declaration has no badge. */
export const Unchanged: Story = { args: { status: 'unchanged' } };
export const TreeSize: Story = { args: { status: 'modified', size: 'tree' } };

export const AllStates: Story = {
  render: () => (
    <div style={{ display: 'flex', gap: 24 }}>
      {(['row', 'tree'] as const).map((size) => (
        <div key={size} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <code>{size}</code>
          <DeclStatusBadge status="added" size={size} />
          <DeclStatusBadge status="modified" size={size} />
          <DeclStatusBadge status="deleted" size={size} />
        </div>
      ))}
    </div>
  ),
};
