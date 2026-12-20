import type { Meta, StoryObj } from '@storybook/react-vite';

import { legalVersion } from '../../lib/legal';
import { ConsentStepScreen } from '../Onboarding/screens';
import { ConsentScreen } from './ConsentScreen';
import { QuitConfirmDialog } from './QuitConfirmDialog';

// Presentational: `ConsentGate` owns when it opens (docs/design.md §22).
const meta = {
  title: 'Components/QuitConfirmDialog',
  component: QuitConfirmDialog,
  parameters: { layout: 'fullscreen' },
  args: { returnFocusTo: document.body, busy: false, onCancel: () => {}, onQuit: () => {} },
} satisfies Meta<typeof QuitConfirmDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** `同意しない` pressed in the app, over the consent screen. */
export const OverConsentScreen: Story = {
  render: (args) => (
    <>
      <ConsentScreen
        status={{
          required: true,
          eula_version: legalVersion('eula'),
          privacy_version: legalVersion('privacy'),
          accepted: null,
        }}
        busy={false}
        error={null}
        stale={false}
        declined={false}
        outdated={false}
        onReload={() => {}}
        onAccept={() => {}}
        onDecline={() => {}}
      />
      <QuitConfirmDialog {...args} />
    </>
  ),
};

/** `同意しない` pressed in the app on the first-run guide's ②. */
export const OverConsentStep: Story = {
  render: (args) => (
    <>
      <ConsentStepScreen
        status={{ required: true, eula_version: legalVersion('eula'), privacy_version: legalVersion('privacy'), accepted: null }}
        recorded={false}
        busy={false}
        error={null}
        stale={false}
        declined={false}
        outdated={false}
        onReload={() => {}}
        onBack={() => {}}
        onDecline={() => {}}
        onNext={() => {}}
      />
      <QuitConfirmDialog {...args} />
    </>
  ),
};

/** The quit is under way: both buttons are disabled. */
export const Quitting: Story = { args: { busy: true } };
