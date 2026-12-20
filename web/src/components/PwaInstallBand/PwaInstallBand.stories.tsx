import type { Meta, StoryObj } from '@storybook/react-vite';

import { PWA_INSTALL_DISMISSED_KEY } from '../../lib/pwa';
import { PwaInstallBand } from './PwaInstallBand';

const meta = {
  title: 'Components/PwaInstallBand',
  component: PwaInstallBand,
  parameters: { layout: 'fullscreen' },
  args: { shown: true },
  beforeEach: () => {
    // Closing the band remembers it in `localStorage`; start with it open.
    try {
      localStorage.removeItem(PWA_INSTALL_DISMISSED_KEY);
    } catch {
      // storage unavailable: the band shows anyway
    }
  },
} satisfies Meta<typeof PwaInstallBand>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
