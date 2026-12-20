import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { translator } from '../../i18n';
import { untrustedLspMessage } from '../../lib/callsTree';
import { EmptyMark } from './EmptyMark';

const UNTRUSTED = untrustedLspMessage(false, 'rust', translator('en'));

const meta = {
  title: 'Sidebar/EmptyMark',
  component: EmptyMark,
  args: { text: 'Loading…', busy: false },
  argTypes: { icon: { control: 'select', options: [undefined, 'sleeping', 'sonar'] } },
  decorators: [
    (Story) => (
      <div
        style={{
          width: 260,
          margin: 16,
          padding: 16,
          background: 'var(--panel-bg)',
          border: '1px solid var(--border)',
          color: 'var(--text)',
        }}
      >
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof EmptyMark>;

export default meta;
type Story = StoryObj<typeof meta>;

/** `CallsTree`'s root-level pending state: the favicon breathes. */
export const Busy: Story = { args: { text: 'Loading…', busy: true } };
export const Favicon: Story = { args: { text: 'Go language server failed', title: 'gopls exited with status 2' } };
/** `FileTree` when "Hide viewed" has emptied the tree. */
export const Sleeping: Story = { args: { text: 'Nothing left to stare at.', icon: 'sleeping' } };
/** `CallsTree`'s no-root state. */
export const Sonar: Story = { args: { text: 'Select a declaration (n / p)', icon: 'sonar' } };
export const WithAction: Story = {
  args: {
    text: UNTRUSTED.text,
    action: UNTRUSTED.turnOnLink ? { label: 'Turn on…', onClick: fn() } : undefined,
  },
};
