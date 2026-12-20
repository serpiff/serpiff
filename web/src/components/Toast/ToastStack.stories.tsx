import type { Meta, StoryObj } from '@storybook/react-vite';

import { AUTO_DISMISS_MS } from '../../lib/toasts';
import { useAppStore } from '../../store';
import { ToastStack } from './ToastStack';

// An `info` toast times out after `AUTO_DISMISS_MS.info` (not configurable per
// toast). So the sample stays up, `beforeEach` drops the `setTimeout` calls
// with exactly that delay while the story is mounted. `beforeEach` runs again
// on every args / globals change, so the patch is applied only once.
let patched = false;

function keepInfoToastsUp() {
  if (patched) return () => {};
  patched = true;
  const original = window.setTimeout;
  window.setTimeout = ((handler: TimerHandler, delay?: number, ...rest: unknown[]) =>
    delay === AUTO_DISMISS_MS.info ? 0 : original(handler, delay, ...rest)) as typeof window.setTimeout;
  return () => {
    window.setTimeout = original;
    patched = false;
  };
}

const meta = {
  title: 'Components/ToastStack',
  component: ToastStack,
  parameters: { layout: 'fullscreen' },
  decorators: [
    (Story) => (
      <div style={{ height: '100vh', minHeight: 260 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof ToastStack>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Info: Story = {
  beforeEach: () => {
    useAppStore.setState({ toasts: [{ id: 1, tone: 'info', text: 'Copied the summary' }] });
    return keepInfoToastsUp();
  },
};

/** A `danger` toast never times out; only its close button dismisses it. */
export const Danger: Story = {
  beforeEach: () => {
    useAppStore.setState({
      toasts: [{ id: 1, tone: 'danger', text: 'Failed to copy the summary: not allowed' }],
    });
  },
};

/** The stack holds at most `MAX_TOASTS` (3). */
export const Stacked: Story = {
  beforeEach: () => {
    useAppStore.setState({
      toasts: [
        { id: 1, tone: 'info', text: 'Head updated to 3f9a1c2' },
        { id: 2, tone: 'danger', text: 'Refresh failed: GitHub returned 502 Bad Gateway' },
        { id: 3, tone: 'info', text: "Definition is outside the repository — can't peek" },
      ],
    });
    return keepInfoToastsUp();
  },
};
