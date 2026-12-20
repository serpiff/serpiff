import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { narrowScreen } from '../../../.storybook/narrow';
import type { BrowserSubscription, PushBrowser } from '../../lib/pushBrowser';
import type { PushCapabilities } from '../../lib/webPush';
import { PushSheet } from './PushSheet';

// The sheet reads `GET /api/remote/push` (the dev server answers 403 for a story, so the switch stays off) and the browser through a
// fake, so each story shows one of the states the sheet has to word (docs/design.md §97 「画面」).
const CAPS: PushCapabilities = { hasPushManager: true, hasNotification: true, hasServiceWorker: true, iosTab: false, permission: 'default' };

function fakeBrowser(over: Partial<PushCapabilities>, subscribed = false): PushBrowser {
  const sub: BrowserSubscription = { toJSON: () => ({ endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'p', auth: 'a' } }), unsubscribe: async () => true };
  return {
    capabilities: () => ({ ...CAPS, ...over }),
    getSubscription: async () => (subscribed ? sub : null),
    subscribe: async () => sub,
    requestPermission: async () => 'granted',
  };
}

const meta = {
  title: 'Components/PushSheet',
  component: PushSheet,
  args: { onClose: fn(), browser: fakeBrowser({}) },
  argTypes: { onClose: { control: false }, browser: { control: false } },
  parameters: { layout: 'fullscreen' },
  beforeEach: () => narrowScreen(),
} satisfies Meta<typeof PushSheet>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The browser can: the switch, the four triggers and the test button (the server is not reachable in Storybook, so the sheet says it could not read the settings). */
export const Default: Story = {};

/** An iOS browser tab (or a browser with no `PushManager`): the switch is replaced by the home-screen note. */
export const NeedsHomeScreen: Story = { args: { browser: fakeBrowser({ iosTab: true }) } };

/** The permission was refused: only the OS settings can undo it. */
export const Denied: Story = { args: { browser: fakeBrowser({ permission: 'denied' }) } };
