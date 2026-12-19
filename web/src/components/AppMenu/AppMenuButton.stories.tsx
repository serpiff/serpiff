import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';

import { AppMenuButton } from './AppMenuButton';

// docs/design.md §18 「手動」, §59: the "…" button at the right end of the Develop and home headers.
const meta = {
  title: 'AppMenu/AppMenuButton',
  component: AppMenuButton,
  decorators: [
    (Story) => (
      <div style={{ display: 'flex', justifyContent: 'flex-end', padding: '8px 14px', minHeight: 160, background: 'var(--panel-bg)', color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AppMenuButton>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Closed: Story = {};

/** Open: the button looks pressed, and the menu has Setup… and Keyboard shortcuts only. */
export const Open: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'More actions' }));
    const menu = within(canvasElement.ownerDocument.body);
    await expect(menu.getByRole('menuitem', { name: 'Setup…' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Keyboard shortcuts/ })).toBeVisible();
  },
};

/** The home screen's menu (docs/design.md §91): `Connect from phone…` above Setup… and Keyboard shortcuts. */
export const HomeScreen: Story = {
  args: { remoteAccess: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'More actions' }));
    const menu = within(canvasElement.ownerDocument.body);
    await expect(menu.getByRole('menuitem', { name: 'Connect from phone…' })).toBeVisible();
  },
};
