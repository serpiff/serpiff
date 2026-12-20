import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import { useAppStore } from '../../store';
import { AppModeToggle } from './AppModeToggle';
import { HeaderModeToggle } from './HeaderModeToggle';

// docs/design.md §59 「モードのトグル」.
const meta = {
  title: 'AppModeToggle/AppModeToggle',
  component: AppModeToggle,
  args: { mode: 'review', onChange: fn() },
  decorators: [
    (Story) => (
      <div style={{ padding: 16, background: 'var(--panel-bg)', color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AppModeToggle>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Review: the R icon; pressing asks for the Develop mode. */
export const Review: Story = {};

/** Develop: the D icon, `aria-pressed` on. */
export const Develop: Story = { args: { mode: 'develop' } };

/** One button swaps the modes: from Review it asks for Develop, from Develop for Review. */
export const Switching: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const button = canvas.getByRole('button', { name: 'Develop mode' });
    await expect(button).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(button);
    await expect(args.onChange).toHaveBeenCalledWith('develop');
  },
};

export const SwitchingBack: Story = {
  args: { mode: 'develop' },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const button = canvas.getByRole('button', { name: 'Develop mode' });
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(button);
    await expect(args.onChange).toHaveBeenCalledWith('review');
  },
};

/** §7「セッションを開く間の表示」: while the server processes a `serp ... --open` request, the header shows a
 * ring and "Opening…" right of the toggle; the window stays usable. */
export const Opening: Story = {
  render: () => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
      <HeaderModeToggle />
    </div>
  ),
  beforeEach: () => {
    useAppStore.setState({ openingModes: ['review', 'develop'] });
    return () => useAppStore.setState({ openingModes: [] });
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('status')).toHaveTextContent('Opening…');
  },
};
