import { useRef, useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';

import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from './Dialog';

const meta = {
  title: 'Components/Dialog',
  component: Dialog,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Dialog>;

export default meta;
type Story = StoryObj<typeof meta>;

const noop = () => {};

function Body({ children }: { children?: string }) {
  return <p style={{ margin: '0 0 12px', fontSize: 13 }}>{children ?? 'The dialog body.'}</p>;
}

/** The three widths: sm 480px, md 560px (the default), lg 760px. */
export const Sm: Story = {
  args: { title: 'Small dialog', size: 'sm', onClose: noop },
  render: (args) => (
    <Dialog {...args}>
      <Body />
      <ButtonRow>
        <Button onClick={args.onClose}>Close</Button>
      </ButtonRow>
    </Dialog>
  ),
};

export const Md: Story = {
  args: { title: 'Medium dialog', onClose: noop },
  render: (args) => (
    <Dialog {...args}>
      <Body />
      <ButtonRow>
        <Button onClick={args.onClose}>Cancel</Button>
        <Button variant="primary">Save</Button>
      </ButtonRow>
    </Dialog>
  ),
};

export const Lg: Story = {
  args: { title: 'Large dialog', size: 'lg', onClose: noop },
  render: (args) => (
    <Dialog {...args}>
      <Body />
      <ButtonRow>
        <Button onClick={args.onClose}>Close</Button>
      </ButtonRow>
    </Dialog>
  ),
};

/** An `alertdialog` that can only be answered with its buttons: no `onClose`, so no ✕ and no Escape. */
export const WithoutCloseButton: Story = {
  args: { title: 'Quit serpiff?', role: 'alertdialog', size: 'sm' },
  render: (args) => (
    <Dialog {...args}>
      <Body>Nothing closes this but the buttons.</Body>
      <ButtonRow>
        <Button>Cancel</Button>
        <Button variant="primary" tone="danger">
          Quit
        </Button>
      </ButtonRow>
    </Dialog>
  ),
};

/** `headerExtra` sits after the heading, the ✕ stays at the far end. */
export const HeaderExtra: Story = {
  args: {
    title: 'Setup',
    onClose: noop,
    headerExtra: <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Checking…</span>,
  },
  render: (args) => (
    <Dialog {...args}>
      <Body />
    </Dialog>
  ),
};

/** `busy`: the ✕ is disabled, and Escape and the backdrop do not close. */
export const Busy: Story = {
  args: { title: 'Working…', busy: true, onClose: noop },
  render: (args) => (
    <Dialog {...args}>
      <Body>Press Escape or click the backdrop: nothing happens.</Body>
      <ButtonRow>
        <Button disabled>Cancel</Button>
        <Button variant="primary" busy>
          Saving…
        </Button>
      </ButtonRow>
    </Dialog>
  ),
};

function StackedDemo() {
  const [upper, setUpper] = useState(true);
  const fieldRef = useRef<HTMLInputElement>(null);
  return (
    <Dialog title="Lower dialog" initialFocus={fieldRef} onClose={noop}>
      <Body>Escape on the upper dialog closes it, and the focus comes back to the field.</Body>
      <input ref={fieldRef} aria-label="Field" style={{ marginBottom: 12 }} />
      <ButtonRow>
        <Button onClick={() => setUpper(true)} disabled={upper}>
          Show the upper dialog
        </Button>
      </ButtonRow>
      {upper && (
        <Dialog title="Upper dialog" size="sm" onClose={() => setUpper(false)}>
          <Body />
          <ButtonRow>
            <Button variant="primary" onClick={() => setUpper(false)}>
              Close
            </Button>
          </ButtonRow>
        </Dialog>
      )}
    </Dialog>
  );
}

/** Two dialogs: Escape closes the upper one; the lower takes the focus back. */
export const Stacked: Story = {
  // The Story type wants `args` (the meta has none); the render below ignores them.
  args: { title: '' },
  render: () => <StackedDemo />,
};
