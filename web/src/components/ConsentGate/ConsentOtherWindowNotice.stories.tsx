import type { Meta, StoryObj } from '@storybook/react-vite';

import { ConsentOtherWindowNotice } from './ConsentOtherWindowNotice';

// The Develop window's stand-in for the consent screen and the first-run guide (docs/design.md §89).
const meta = {
  title: 'Components/ConsentOtherWindowNotice',
  component: ConsentOtherWindowNotice,
  parameters: { layout: 'fullscreen' },
  args: { kind: 'consent', onShow: () => {} },
} satisfies Meta<typeof ConsentOtherWindowNotice>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Consent is what is missing. */
export const Consent: Story = {};

/** The first-run guide is not finished. */
export const Onboarding: Story = { args: { kind: 'onboarding' } };
