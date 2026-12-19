import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { PairingScreen } from './PairingScreen';

// The phone's screen before it is paired (docs/design.md §91 「認証」). Phone-sized by default.
const meta = {
  title: 'Components/PairingScreen',
  component: PairingScreen,
  args: { initialCode: null, iosTab: false, defaultName: 'iPhone', onPaired: fn() },
  argTypes: { onPaired: { control: false } },
  parameters: { layout: 'fullscreen', viewport: { defaultViewport: 'mobile1' } },
} satisfies Meta<typeof PairingScreen>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Opened without a code (the Home Screen app, or the address typed by hand): type the code shown on the Mac. */
export const Empty: Story = {};

/** From the QR (`/pair#code=…`) on Android or a PC: the code is already in; one tap pairs. */
export const WithCode: Story = { args: { initialCode: 'K7QX3MWD', defaultName: 'Pixel' } };

/** The same screen in Japanese. */
export const Japanese: Story = { args: { language: 'ja', defaultName: 'iPhone' } };

/** An iOS browser tab opened with no code: the form, with a tip above it about adding to the Home Screen first. */
export const IosTabWithoutCode: Story = { args: { iosTab: true } };

/** The QR opened in an iOS browser tab: pairing here would not reach the Home Screen app (separate storage), so it explains and shows the code to type there. */
export const IosTab: Story = { args: { initialCode: 'K7QX3MWD', iosTab: true } };
