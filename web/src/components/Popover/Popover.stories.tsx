import { useRef, useState } from 'react';
import type { ComponentType, RefObject } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';

import { Button } from '../Button/Button';
import { CloseButton } from '../IconButton/CloseButton';
import { Popover } from './Popover';

const meta = {
  title: 'Components/Popover',
  component: Popover,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Popover>;

export default meta;
type Story = StoryObj<typeof meta>;

const noop = () => {};

/** An opener button and the popover under it, open from the start. */
function Opener({
  justify = 'flex-start',
  align = 'center',
  content: Content,
}: {
  justify?: string;
  align?: string;
  content: ComponentType<DemoProps>;
}) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(true);
  return (
    <div style={{ height: '100vh', padding: 24, display: 'flex', justifyContent: justify, alignItems: align }}>
      <Button ref={anchorRef} onClick={() => setOpen((o) => !o)}>
        Toggle
      </Button>
      {open && <Content anchorRef={anchorRef} close={() => setOpen(false)} />}
    </div>
  );
}

interface DemoProps {
  anchorRef: RefObject<HTMLButtonElement | null>;
  close: () => void;
}

const rowStyle = { margin: 0, fontSize: 13 };

/** `wide`: 340px, a fixed heading and a body that scrolls once the window is short (`bodyRef`). */
export const Wide: Story = {
  args: { anchorRef: { current: null }, role: 'dialog', 'aria-label': 'Notices', onClose: noop },
  render: () => (
    <Opener align="flex-start" content={WideDemo} />
  ),
};

function WideDemo({ anchorRef, close }: DemoProps) {
  const bodyRef = useRef<HTMLDivElement>(null);
  return (
    <Popover anchorRef={anchorRef} bodyRef={bodyRef} role="dialog" aria-label="Notices" onClose={close}>
      {(dismiss) => (
        <>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <strong style={{ fontSize: 13 }}>Notices</strong>
            <CloseButton size={20} onClick={dismiss} />
          </div>
          <div ref={bodyRef} style={{ display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0, overflowY: 'auto' }}>
            {Array.from({ length: 30 }, (_, i) => (
              <p key={i} style={rowStyle}>
                Row {i + 1}: a notice that is long enough to take some room in the list.
              </p>
            ))}
          </div>
        </>
      )}
    </Popover>
  );
}

function FitDemo({ anchorRef, close }: DemoProps) {
  return (
    <Popover anchorRef={anchorRef} role="dialog" aria-label="Settings" width="fit" onClose={close}>
      <label style={rowStyle}>
        <input type="checkbox" /> A setting
      </label>
      <label style={rowStyle}>
        <input type="checkbox" /> Another setting
      </label>
    </Popover>
  );
}

/** `fit`: follows its content, 180px at least. */
export const Fit: Story = {
  args: { anchorRef: { current: null }, role: 'dialog', 'aria-label': 'Settings', onClose: noop },
  render: () => <Opener align="flex-start" content={FitDemo} />,
};

function MenuDemo({ anchorRef, close }: DemoProps) {
  return (
    <Popover anchorRef={anchorRef} role="menu" aria-label="More" width="fit" padding="menu" onClose={close}>
      {['Open in editor', 'Copy link', 'Reload'].map((label) => (
        <button key={label} type="button" role="menuitem" style={{ textAlign: 'left', padding: '6px 8px' }} onClick={close}>
          {label}
        </button>
      ))}
    </Popover>
  );
}

/** `menu`: 4px padding and no gap, for rows that fill the width. */
export const Menu: Story = {
  args: { anchorRef: { current: null }, role: 'menu', 'aria-label': 'More', onClose: noop },
  render: () => <Opener align="flex-start" content={MenuDemo} />,
};

function NestedDemo({ anchorRef, close }: DemoProps) {
  const innerAnchorRef = useRef<HTMLButtonElement>(null);
  const [inner, setInner] = useState(true);
  return (
    <Popover anchorRef={anchorRef} role="dialog" aria-label="Outer" onClose={close}>
      <p style={rowStyle}>Escape closes the inner popover first, then this one.</p>
      <Button ref={innerAnchorRef} onClick={() => setInner((o) => !o)}>
        Inner
      </Button>
      {inner && (
        <Popover anchorRef={innerAnchorRef} role="dialog" aria-label="Inner" width="fit" onClose={() => setInner(false)}>
          <p style={rowStyle}>The inner popover.</p>
        </Popover>
      )}
    </Popover>
  );
}

export const Nested: Story = {
  args: { anchorRef: { current: null }, role: 'dialog', 'aria-label': 'Outer', onClose: noop },
  render: () => (
    <Opener align="flex-start" content={NestedDemo} />
  ),
};

function EndDemo({ anchorRef, close }: DemoProps) {
  return (
    <Popover anchorRef={anchorRef} role="dialog" aria-label="Settings" width="fit" align="end" onClose={close}>
      <p style={rowStyle}>Right-aligned under the button.</p>
    </Popover>
  );
}

/** The anchor at the window's right edge: `end` lines up with its right edge and stays 16px inside. */
export const EndAtRightEdge: Story = {
  args: { anchorRef: { current: null }, role: 'dialog', 'aria-label': 'Settings', onClose: noop },
  render: () => <Opener justify="flex-end" align="flex-start" content={EndDemo} />,
};

function AboveDemo({ anchorRef, close }: DemoProps) {
  return (
    <Popover anchorRef={anchorRef} role="dialog" aria-label="Settings" width="fit" align="end" onClose={close}>
      <p style={rowStyle}>Opened above the button.</p>
    </Popover>
  );
}

/** The anchor at the bottom right: too little room below, so it opens upward. */
export const OpensAbove: Story = {
  args: { anchorRef: { current: null }, role: 'dialog', 'aria-label': 'Settings', onClose: noop },
  render: () => <Opener justify="flex-end" align="flex-end" content={AboveDemo} />,
};
