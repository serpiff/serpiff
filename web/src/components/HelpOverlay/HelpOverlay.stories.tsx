import type { Meta, StoryObj } from '@storybook/react-vite';

import { useAppStore } from '../../store';
import { HelpOverlay } from './HelpOverlay';

const meta = {
  title: 'Components/HelpOverlay',
  component: HelpOverlay,
  parameters: { layout: 'fullscreen' },
  beforeEach: () => {
    useAppStore.setState({ helpOpen: true });
  },
} satisfies Meta<typeof HelpOverlay>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Open: Story = {};
