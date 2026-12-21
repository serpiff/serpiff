import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { remoteKeys } from '../../api/remote';
import type { RemoteDevice, RemoteSettings, TailscaleStatus } from '../../api/remote';
import { LOADING } from '../../../.storybook/queryClient';
import type { QuerySeed } from '../../../.storybook/queryClient';
import { RemoteAccessDialog } from './RemoteAccessDialog';

const SETTINGS: RemoteSettings = {
  enabled: true,
  port: 3940,
  default_port: 3940,
  url: 'https://my-mac.tail1234.ts.net',
  listening: true,
  listener_error: null,
};

const DEVICES: RemoteDevice[] = [
  { id: 1, name: 'iPhone', created_at: '2026-12-01T09:00:00Z', last_used_at: '2026-12-03T01:00:00Z', push: { subscribed: true, error: null, error_at: null } },
  { id: 2, name: 'Pixel', created_at: '2026-11-20T09:00:00Z', last_used_at: null, push: { subscribed: false, error: '410 expired', error_at: '2026-12-02T09:00:00Z' } },
];

const TS_BASE: TailscaleStatus = {
  state: 'off',
  cli: '/usr/local/bin/tailscale',
  host: 'my-mac.tail1234.ts.net',
  url: 'https://my-mac.tail1234.ts.net',
  target: null,
  message: null,
};

/** The default seeds with one Tailscale state. */
function tailscale(status: Partial<TailscaleStatus>, settings: RemoteSettings = SETTINGS): { queryData: QuerySeed[] } {
  return {
    queryData: [
      [remoteKeys.settings(), settings],
      [remoteKeys.devices(), DEVICES],
      [remoteKeys.tailscale(), { ...TS_BASE, ...status }],
    ],
  };
}

const meta = {
  title: 'Components/RemoteAccessDialog',
  component: RemoteAccessDialog,
  args: { onClose: fn() },
  argTypes: { onClose: { control: false } },
  parameters: {
    layout: 'fullscreen',
    queryData: [
      [remoteKeys.settings(), SETTINGS],
      [remoteKeys.devices(), DEVICES],
      [remoteKeys.tailscale(), { ...TS_BASE, state: 'serving' }],
    ],
  },
} satisfies Meta<typeof RemoteAccessDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Turned on and listening, with two paired devices (docs/design.md §91 「設定のダイアログ」). */
export const Listening: Story = {};

/** Off: the state line says so, and `Add a device` is disabled until it is turned on. */
export const Off: Story = {
  parameters: {
    queryData: [
      [remoteKeys.settings(), { ...SETTINGS, enabled: false, listening: false, url: null }],
      [remoteKeys.devices(), []],
      [remoteKeys.tailscale(), { ...TS_BASE, state: 'off' }],
    ],
  },
};

/** The port was taken: the error from the failed bind is shown, and the listener is not up. */
export const ListenerError: Story = {
  parameters: {
    queryData: [
      [remoteKeys.settings(), { ...SETTINGS, listening: false, listener_error: 'Address already in use (os error 48)' }],
      [remoteKeys.devices(), DEVICES],
      [remoteKeys.tailscale(), { ...TS_BASE, state: 'serving' }],
    ],
  },
};

/** `Add a device` pressed while forwarding: the QR code of the pairing URL (the only QR; the one of the Tailscale URL is hidden meanwhile), the code in large type, the time left, and `Cancel` (the code is cancelled on the server and the box closes). */
export const AddingADevice: Story = {
  args: {
    initialPairing: {
      code: 'K7QX3MWD',
      expires_at: '2099-01-01T00:10:00Z',
      pair_url: 'https://my-mac.tail1234.ts.net/pair#code=K7QX3MWD',
    },
  },
};

/** Forwarding, but no Tailscale URL is saved yet: no pairing QR, only the code and a note to set the URL (the QR of the detected URL stays, and `Use this URL` is offered). */
export const AddingADeviceWithoutUrl: Story = {
  args: { initialPairing: { code: 'K7QX3MWD', expires_at: '2099-01-01T00:10:00Z', pair_url: null } },
  parameters: tailscale({ state: 'serving' }, { ...SETTINGS, url: null }),
};

/** Nothing is forwarding yet (`off`): `Add a device` is disabled, with a note to run `tailscale serve` first (docs/design.md §91). */
export const AddingNeedsServe: Story = { parameters: tailscale({ state: 'off' }) };

/** The code ran out before the phone used it: the note and `Close` (it only hides the box). */
export const CodeExpired: Story = {
  args: { initialPairing: { code: 'K7QX3MWD', expires_at: '2020-01-01T00:00:00Z', pair_url: null } },
};

/** The server no longer takes the code on show (five wrong tries, stopped or remade in another window): the box is closed, the URL QR is back, and a note says to press `Add a device` again. */
export const CodeUnusable: Story = {
  args: { initialPairing: { code: 'K7QX3MWD', expires_at: '2099-01-01T00:10:00Z', pair_url: 'https://my-mac.tail1234.ts.net/pair#code=K7QX3MWD' } },
  parameters: {
    queryData: [
      [remoteKeys.settings(), SETTINGS],
      [remoteKeys.devices(), DEVICES],
      [remoteKeys.tailscale(), { ...TS_BASE, state: 'serving' }],
      [remoteKeys.pairingCode('K7QX3MWD'), { code: null, state: 'none', device: null }],
    ],
  },
};

/** The settings could not be read (a failed query). */
export const LoadFailed: Story = {
  parameters: {
    queryData: [
      [remoteKeys.settings(), new Error('network error')],
      [remoteKeys.devices(), new Error('network error')],
      [remoteKeys.tailscale(), new Error('network error')],
    ],
  },
};

/** Tailscale: nothing forwards 443 yet, so `Run tailscale serve` is offered (and `Add a device` waits for it). */
export const TailscaleOff: Story = { parameters: tailscale({ state: 'off' }, { ...SETTINGS, url: null }) };

/** Tailscale: forwarding to our port; a QR code of the Tailscale URL is shown under the line. */
export const TailscaleServing: Story = { parameters: tailscale({ state: 'serving' }) };

/** Tailscale: serving, but the saved URL is another one: `Use this URL` is offered. */
export const TailscaleServingOtherUrl: Story = {
  parameters: tailscale({ state: 'serving' }, { ...SETTINGS, url: 'https://old-mac.tail1234.ts.net' }),
};

/** Tailscale: 443 forwards to another port; nothing is overwritten, the way to remove it is shown. */
export const TailscaleConflictProxy: Story = { parameters: tailscale({ state: 'conflict', target: 'http://127.0.0.1:3000' }) };

/** Tailscale: a foreground `tailscale serve` in another terminal uses 443. */
export const TailscaleConflictForeground: Story = { parameters: tailscale({ state: 'conflict', target: 'foreground:443' }) };

/** Tailscale: 443 is a TCP forward. */
export const TailscaleConflictTcp: Story = { parameters: tailscale({ state: 'conflict', target: 'tcp:127.0.0.1:22' }) };

/** Tailscale: 443's `/` serves a file. */
export const TailscaleConflictPath: Story = { parameters: tailscale({ state: 'conflict', target: 'path:/Users/me/site' }) };

/** Tailscale: 443's `/` redirects. */
export const TailscaleConflictRedirect: Story = { parameters: tailscale({ state: 'conflict', target: 'redirect:https://example.com' }) };

/** Tailscale: 443's `/` is a fixed text. */
export const TailscaleConflictText: Story = { parameters: tailscale({ state: 'conflict', target: 'text' }) };

/** Tailscale: 443's `/` is a handler this version does not know. */
export const TailscaleConflictUnknown: Story = { parameters: tailscale({ state: 'conflict', target: 'unknown' }) };

/** Tailscale: 443 is plain HTTP. */
export const TailscaleConflictHttp: Story = { parameters: tailscale({ state: 'conflict', target: 'http:443' }) };

/** Tailscale: HTTPS Certificates is not enabled for the tailnet. */
export const TailscaleNoHttps: Story = { parameters: tailscale({ state: 'no_https' }) };

/** Tailscale: not running, and the backend did not say in what state (no parentheses). */
export const TailscaleNotRunningNoState: Story = { parameters: tailscale({ state: 'not_running', message: null }) };

/** Tailscale: stopped or logged out. */
export const TailscaleNotRunning: Story = { parameters: tailscale({ state: 'not_running', message: 'Stopped' }) };

/** Tailscale: exposed to the internet with funnel. */
export const TailscaleFunnel: Story = { parameters: tailscale({ state: 'funnel' }) };

/** Tailscale: the CLI failed (the app is not running). */
export const TailscaleError: Story = {
  parameters: tailscale({ state: 'error', host: null, url: null, message: 'failed to connect to local Tailscale service; is Tailscale running?' }),
};

/** Tailscale: no CLI found, so the command is shown to copy. */
export const TailscaleNotFound: Story = { parameters: tailscale({ state: 'not_found', cli: null, host: null, url: null }) };

/** Tailscale: the state could not be read. */
export const TailscaleLoadFailed: Story = {
  parameters: {
    queryData: [
      [remoteKeys.settings(), SETTINGS],
      [remoteKeys.devices(), DEVICES],
      [remoteKeys.tailscale(), new Error('network error')],
    ],
  },
};

/** Tailscale: the state is still being read. */
export const TailscaleLoading: Story = {
  parameters: {
    queryData: [
      [remoteKeys.settings(), SETTINGS],
      [remoteKeys.devices(), DEVICES],
      [remoteKeys.tailscale(), LOADING],
    ],
  },
};
