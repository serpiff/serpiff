import type { Meta, StoryObj } from '@storybook/react-vite';
import { useRef } from 'react';
import { fn } from 'storybook/test';

import { HEADER_BUTTON_ORDER, movableButtonKeys } from '../../lib/headerOverflow';
import type { HeaderButtonKey } from '../../lib/headerOverflow';
import { CheckIcon } from '../Icons/CheckIcon';
import { CommentsIcon } from '../Icons/CommentsIcon';
import { DiffLayoutIcon } from '../Icons/DiffLayoutIcon';
import { EyeIcon } from '../Icons/EyeIcon';
import { DevelopModeIcon } from '../Icons/DevelopModeIcon';
import { KeyboardIcon } from '../Icons/KeyboardIcon';
import { WrenchIcon } from '../Icons/WrenchIcon';
import { MoreIcon } from '../Icons/MoreIcon';
import { SettingsIcon } from '../Icons/SettingsIcon';
import { TerminalIcon } from '../Icons/TerminalIcon';
import { HeaderOverflowMenu } from './HeaderOverflowMenu';
import type { OverflowMenuItemContent } from './HeaderOverflowMenu';

// Row content as `HeaderBar.tsx`'s `overflowMenuItems` builds it (the label is
// the action a press performs; the icon draws the current state).
const ITEMS: Record<HeaderButtonKey, OverflowMenuItemContent> = {
  stack: { icon: <span aria-hidden="true">≣</span>, label: 'Stack: 2 of 3', onSelect: fn(), closesMenu: true },
  layout: {
    icon: <DiffLayoutIcon size={14} layout="split" />,
    label: 'Unified view',
    shortcut: 'u',
    onSelect: fn(),
    closesMenu: false,
  },
  eye: { icon: <EyeIcon size={14} closed={false} />, label: 'Hide viewed', shortcut: 'h', onSelect: fn(), closesMenu: false },
  comments: {
    icon: <CommentsIcon size={14} hidden={false} />,
    label: 'Hide comments',
    shortcut: 'c',
    onSelect: fn(),
    closesMenu: false,
  },
  viewedPatterns: {
    icon: <CheckIcon size={14} />,
    label: 'Viewed patterns…',
    onSelect: fn(),
    closesMenu: true,
    returnFocusOnClose: true,
  },
  openInDevelop: {
    icon: <DevelopModeIcon size={14} />,
    label: 'Open in Develop',
    onSelect: fn(),
    closesMenu: true,
    returnFocusOnClose: true,
  },
  settings: {
    icon: <SettingsIcon size={14} />,
    label: 'Settings',
    shortcut: ',',
    onSelect: fn(),
    closesMenu: true,
    returnFocusOnClose: true,
  },
};

// The menu's own row (docs/design.md §7 「「…」メニュー」): Setup… and Keyboard shortcuts are always there, after the moved buttons.
const HELP_ITEMS: OverflowMenuItemContent[] = [
  { icon: <WrenchIcon size={14} />, label: 'Setup…', onSelect: fn(), closesMenu: true, returnFocusOnClose: true },
  { icon: <KeyboardIcon size={14} />, label: 'Keyboard shortcuts', shortcut: '?', onSelect: fn(), closesMenu: true, returnFocusOnClose: true },
];

const ALL_KEYS: HeaderButtonKey[] = [...HEADER_BUTTON_ORDER];

// The menu is a `Popover` (`position: fixed`, right-aligned to the "…" button and
// kept inside the window, docs/design.md §49), so the story supplies a
// right-aligned anchor row and leaves room below it for the menu to hang into.
function Anchored(props: {
  keys: HeaderButtonKey[];
  items: Record<HeaderButtonKey, OverflowMenuItemContent>;
  extraItems?: OverflowMenuItemContent[];
  onClose: () => void;
}) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  return (
    <div style={{ width: 280, height: 340, margin: 16, color: 'var(--text)' }}>
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <button
          type="button"
          ref={anchorRef}
          aria-label="More actions"
          style={{ padding: 6, color: 'inherit', background: 'var(--panel-bg)', border: '1px solid var(--border)', borderRadius: 6 }}
        >
          <MoreIcon size={14} />
        </button>
        <HeaderOverflowMenu anchorRef={anchorRef} {...props} />
      </div>
    </div>
  );
}

const meta = {
  title: 'DiffView/HeaderOverflowMenu',
  component: Anchored,
  args: { keys: ALL_KEYS, items: ITEMS, extraItems: HELP_ITEMS, onClose: fn() },
} satisfies Meta<typeof Anchored>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Every button moved into the menu (the narrowest header). */
export const AllItems: Story = {};
/** Issue #1336 (docs/design.md §74): a bar that has had to move everything, the `≣ 2/3` chip last: its row leads the right-hand group. */
export const WithStackRow: Story = { args: { keys: movableButtonKeys(true, true) } };
/** A `local_branch` session has no comments, so that button never exists: everything else moved. */
export const AllItemsWithoutComments: Story = { args: { keys: movableButtonKeys(false) } };
/** A middle step of the overflow: only the rightmost buttons have moved. */
export const PartlyMoved: Story = { args: { keys: ['settings', 'openInDevelop'] } };

/** Issue #416 (docs/design.md §39): `Setup script…` comes before Setup… and Keyboard shortcuts among the menu's own rows, for a managed worktree (a script set or not, Issue #786). */
export const WithSetupScript: Story = {
  args: {
    keys: ['settings', 'openInDevelop'],
    extraItems: [{ icon: <TerminalIcon size={14} />, label: 'Setup script…', onSelect: fn(), closesMenu: true }, ...HELP_ITEMS],
  },
};
/** A wide header: nothing moved, the menu holds only its own rows, Setup… and Keyboard shortcuts (no separator). */
export const OnlyOwnRows: Story = { args: { keys: [] } };
