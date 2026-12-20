import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, screen, userEvent, within } from 'storybook/test';

import { keys } from '../../api/queries';
import { FeedbackButton } from './FeedbackButton';

// The rail's feedback button (Issue #1476, docs/design.md §13). In the app it sits above the phone button at the bottom of
// the left rail; here it is at the bottom left of a 40px column. The menu is drawn into the page root (a portal), to its right.
const meta = {
  title: 'Feedback/FeedbackButton',
  component: FeedbackButton,
  parameters: { layout: 'fullscreen', queryData: [[keys.about(), { version: '1.2.3', os_version: '15.1' }]] },
  decorators: [
    (Story) => (
      <div style={{ display: 'flex', alignItems: 'flex-end', height: '100vh' }}>
        <div style={{ width: 40, borderRight: '1px solid var(--border)', background: 'var(--panel-bg)', color: 'var(--text)' }}>
          <Story />
        </div>
      </div>
    ),
  ],
} satisfies Meta<typeof FeedbackButton>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Closed: the speech bubble with a `!`, named 「フィードバックを送る」 / "Send feedback" on hover. */
export const Closed: Story = {};

/** Open: the two rows to the right of the button, the first one focused. */
export const MenuOpen: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Send feedback' }));
    await expect(screen.getByRole('menuitem', { name: 'Report a bug' })).toHaveFocus();
    await expect(screen.getByRole('menuitem', { name: 'Request a feature' })).toBeVisible();
  },
};
