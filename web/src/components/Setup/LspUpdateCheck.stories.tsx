import type { Meta, StoryObj } from '@storybook/react-vite';

import { keys } from '../../api/queries';
import { LSP_UPDATES } from '../../../.storybook/fixtures';
import { LspUpdateCheck } from './LspUpdateCheck';

const meta = {
  title: 'Setup/LspUpdateCheck',
  component: LspUpdateCheck,
  decorators: [
    (Story) => (
      <div style={{ width: 260, margin: 16, display: 'flex', justifyContent: 'flex-end', color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
  parameters: { queryData: [[keys.lspUpdates(), LSP_UPDATES]] },
} satisfies Meta<typeof LspUpdateCheck>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The button, and `Checked 2m ago` under it. */
export const Checked: Story = {};
/** No check has finished yet: the button alone. */
export const NeverChecked: Story = {
  parameters: { queryData: [[keys.lspUpdates(), { checked_at: null, checking: false, languages: {} }]] },
};
/** A check is running (the server's own): `Checking…`, the button is `aria-disabled`. */
export const Checking: Story = {
  parameters: { queryData: [[keys.lspUpdates(), { ...LSP_UPDATES, checking: true }]] },
};
