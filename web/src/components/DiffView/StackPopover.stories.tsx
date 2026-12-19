import type { Meta, StoryObj } from '@storybook/react-vite';
import { useRef, useState } from 'react';
import { fn } from 'storybook/test';

import type { PrStack, PrStackEntry, PrStackEntryState } from '../../api/types';
import { useAppStore } from '../../store';
import { StackChip } from './StackChip';
import { StackPopover } from './StackPopover';
import type { StackRowAction } from './StackPopover';

const entry = (position: number, state: PrStackEntryState, title = `stack ${position}/3: step ${position}`): PrStackEntry => ({
  position,
  number: 145 + position,
  title,
  state,
  head_ref: `demo/step-${position}`,
});

const STACK: PrStack = {
  number: 149,
  url: 'https://github.com/noi/serpiff-examples/stack/149',
  position: 2,
  size: 3,
  base_ref: 'main',
  total: 3,
  entries: [entry(1, 'merged'), entry(2, 'open'), entry(3, 'draft')],
};

const REPO = { owner: 'noi', name: 'serpiff-examples' };

/** The caller's own rule, as `HeaderBar` makes it: the PR on screen is `current`, the others open or create. */
const byPosition =
  (current: number, created: number[] = [1, 2, 3]) =>
  (e: PrStackEntry): StackRowAction =>
    e.position === current ? { kind: 'current' } : created.includes(e.position) ? { kind: 'open' } : { kind: 'create' };

interface DemoProps {
  onSelect: () => void;
  stack: PrStack;
  rowAction: (e: PrStackEntry) => StackRowAction;
  busy?: boolean;
  pending?: { number: number; kind: 'creating' | 'switching' } | null;
  refreshFailed?: boolean;
}

/** The chip, and the popover under it, open from the start. */
function Demo({ stack, rowAction, busy, pending, refreshFailed, onSelect }: DemoProps) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(true);
  return (
    <div style={{ height: '100vh', padding: 24 }}>
      <StackChip ref={anchorRef} position={stack.position} size={stack.size} open={open} onClick={() => setOpen((o) => !o)} />
      {open && (
        <StackPopover
          anchorRef={anchorRef}
          stack={stack}
          repo={REPO}
          rowAction={rowAction}
          onSelect={onSelect}
          busy={busy}
          pending={pending}
          refreshFailed={refreshFailed}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

const meta = {
  title: 'DiffView/StackPopover',
  component: Demo,
  parameters: { layout: 'fullscreen' },
  args: { stack: STACK, rowAction: byPosition(2), onSelect: fn() },
} satisfies Meta<typeof Demo>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Merged, open (current) and draft; the base branch last. */
export const Default: Story = {};
/** The same in Japanese. */
export const Japanese: Story = {
  beforeEach: () => {
    useAppStore.setState({ language: 'ja' });
    return () => useAppStore.setState({ language: 'en' });
  },
};
/** All four states, a row that has no session yet (`Create`), and one that cannot be opened. */
export const AllStates: Story = {
  args: {
    stack: { ...STACK, size: 4, position: 3, entries: [entry(1, 'merged'), entry(2, 'closed'), entry(3, 'open'), entry(4, 'draft')] },
    rowAction: (e) =>
      e.position === 3 ? { kind: 'current' } : e.position === 4 ? { kind: 'create' } : { kind: 'disabled', reason: 'No worktree for this pull request, and it is already merged or closed' },
  },
};
/** A move that is not from this list (a session is being made elsewhere): the `open` and `create` rows wait, with no spinner. */
export const Waiting: Story = { args: { busy: true, rowAction: byPosition(1, [1, 2]) } };
/** The pressed `Create` row: a spinner in place of the word, `Creating a session…` as its title; the other rows wait. */
export const Creating: Story = { args: { busy: true, pending: { number: 148, kind: 'creating' }, rowAction: byPosition(2, [1, 2]) } };
/** The pressed `Open` row while its session is read first: the spinner, `Switching…` as its title. */
export const Switching: Story = { args: { busy: true, pending: { number: 146, kind: 'switching' }, rowAction: byPosition(2, [1, 2, 3]) } };
/** The pressed row in Japanese. */
export const SwitchingJapanese: Story = {
  args: { busy: true, pending: { number: 146, kind: 'switching' }, rowAction: byPosition(2, [1, 2, 3]) },
  beforeEach: () => {
    useAppStore.setState({ language: 'ja' });
    return () => useAppStore.setState({ language: 'en' });
  },
};
/** The session on screen (the middle row): the whole row's background, the `↗` too, and bold, with no word; the links are blue. */
export const CurrentRow: Story = { args: { rowAction: byPosition(2, [1, 2, 3]) } };
/** The re-read failed: the rows are the last ones read. */
export const RefreshFailed: Story = { args: { refreshFailed: true } };
/** Only the first 100 entries are read: the rest are `+N more`. */
export const More: Story = { args: { stack: { ...STACK, size: 103, total: 103 } } };
/** A long title is cut with an ellipsis; its `title` has the whole. */
export const LongTitle: Story = {
  args: {
    stack: {
      ...STACK,
      entries: [entry(1, 'merged', 'A very long title that does not fit in the list and has to be cut with an ellipsis at the end of the row'), entry(2, 'open'), entry(3, 'draft')],
    },
  },
};
/** A hundred entries: the list scrolls inside the panel, and the heading, the base branch and the rows keep their height. */
export const Hundred: Story = {
  args: {
    stack: {
      ...STACK,
      size: 100,
      total: 100,
      position: 60,
      entries: Array.from({ length: 100 }, (_, i) => entry(i + 1, i < 40 ? 'merged' : i === 59 ? 'open' : 'draft')),
    },
    rowAction: byPosition(60, Array.from({ length: 100 }, (_, i) => i + 1)),
  },
};
