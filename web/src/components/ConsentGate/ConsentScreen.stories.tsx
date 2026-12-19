import type { Meta, StoryObj } from '@storybook/react-vite';

import { legalVersion } from '../../lib/legal';
import { ConsentScreen } from './ConsentScreen';

const EULA = legalVersion('eula');
const PRIVACY = legalVersion('privacy');

// The screen is presentational: `ConsentGate` owns the requests (docs/design.md §22).
const meta = {
  title: 'Components/ConsentScreen',
  component: ConsentScreen,
  parameters: { layout: 'fullscreen' },
  args: {
    status: { required: true, eula_version: EULA, privacy_version: PRIVACY, accepted: null },
    busy: false,
    error: null,
    stale: false,
    declined: false,
    outdated: false,
    onReload: () => {},
    onAccept: () => {},
    onDecline: () => {},
  },
} satisfies Meta<typeof ConsentScreen>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A first run: no earlier agreement. */
export const FirstRun: Story = {};

/** Both documents moved up since the last agreement. */
export const VersionsChanged: Story = {
  args: {
    status: {
      required: true,
      eula_version: EULA,
      privacy_version: PRIVACY,
      accepted: { eula_version: EULA - 1, privacy_version: PRIVACY - 1, accepted_at: '2026-10-07T03:04:05Z' },
    },
  },
};

/** Only the privacy policy moved up. */
export const PrivacyChanged: Story = {
  args: {
    status: {
      required: true,
      eula_version: EULA,
      privacy_version: PRIVACY,
      accepted: { eula_version: EULA, privacy_version: PRIVACY - 1, accepted_at: '2026-10-07T03:04:05Z' },
    },
  },
};

/** `同意しない` in a browser. */
export const DeclinedInBrowser: Story = { args: { declined: true } };

/** The documents changed while the screen was open. */
export const StaleVersion: Story = { args: { stale: true } };

/** Recording the agreement failed. */
export const SaveFailed: Story = { args: { error: 'failed to write the settings' } };

/** The server's versions differ from the bundled texts: only a reload helps. */
export const Outdated: Story = {
  args: { status: { required: true, eula_version: EULA + 1, privacy_version: PRIVACY, accepted: null }, outdated: true },
};
