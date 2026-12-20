import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import type { DeclEntry } from '../../api/types';
import { DiffSourceContext } from '../../lib/diffSource';
import { DeclControls, RenderedDeclControls } from './DeclControls';

const meta = {
  title: 'DiffView/DeclControls',
  component: DeclControls,
  args: {
    status: 'modified',
    changed: false,
    viewed: false,
    onToggleViewed: fn(),
    sinceViewed: null,
  },
  argTypes: {
    status: { control: 'select', options: ['added', 'modified', 'deleted', 'unchanged'] },
  },
  decorators: [
    (Story) => (
      <div style={{ padding: 16, color: 'var(--text)', fontSize: 13 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof DeclControls>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Added: Story = { args: { status: 'added' } };
export const Modified: Story = { args: { status: 'modified' } };
export const Deleted: Story = { args: { status: 'deleted' } };
export const Viewed: Story = { args: { viewed: true } };
/** Viewed once, then changed again: the `!` mark appears. */
export const ChangedSinceViewed: Story = { args: { viewed: true, changed: true } };
/** The "from viewed" / "from base" toggle shows while a unit has a since-viewed diff. */
export const SinceViewedFromViewed: Story = {
  args: { viewed: true, changed: true, sinceViewed: { vsBase: false, onToggle: fn() } },
};
export const SinceViewedFromBase: Story = {
  args: { viewed: true, changed: true, sinceViewed: { vsBase: true, onToggle: fn() } },
};
/** An unchanged unit is out of scope: no badge, no checkbox. */
export const Unchanged: Story = { args: { status: 'unchanged' } };

const renderedDecl = (over: Partial<DeclEntry>): DeclEntry => ({
  key: 'section:1:Install',
  kind: 'section',
  name: 'Install',
  status: 'modified',
  segments: [],
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
  name_span: null,
  ...over,
});

/** A stand-in for the rendered view's 60px status lane (1px border + `22px 12px 22px` + 3px spare),
 * one heading line tall, with a range line sample (`right: 10px`, 4px wide). */
function StatusLane({ decl, readOnly = false }: { decl: DeclEntry; readOnly?: boolean }) {
  return (
    <DiffSourceContext.Provider value={{ readOnly, commit: null, snapshot: null }}>
      <div
        style={{
          position: 'relative',
          width: 60,
          height: 32,
          boxSizing: 'border-box',
          borderLeft: '1px solid var(--border)',
          background: 'var(--panel-bg)',
        }}
      >
        <div style={{ position: 'absolute', left: 0, right: 0, top: 9, display: 'grid', gridTemplateColumns: '22px 12px 22px' }}>
          <RenderedDeclControls decl={decl} onToggleViewed={fn()} />
        </div>
        <span
          aria-hidden
          style={{ position: 'absolute', right: 10, top: 24, bottom: 0, width: 4, background: 'var(--decl-range)' }}
        />
      </div>
    </DiffSourceContext.Provider>
  );
}

const renderedOnly = { controls: { disable: true } };

export const RenderedAdded: Story = { parameters: renderedOnly, render: () => <StatusLane decl={renderedDecl({ status: 'added' })} /> };
export const RenderedModified: Story = { parameters: renderedOnly, render: () => <StatusLane decl={renderedDecl({ status: 'modified' })} /> };
export const RenderedDeleted: Story = { parameters: renderedOnly, render: () => <StatusLane decl={renderedDecl({ status: 'deleted' })} /> };
/** Viewed once, then changed again: the `!` sits in its own 12px column right of the badge. */
export const RenderedChangedSinceViewed: Story = {
  parameters: renderedOnly,
  render: () => <StatusLane decl={renderedDecl({ viewed: true, changed_since_viewed: true })} />,
};
/** Out of scope: no `!`, no checkbox; the 12px column stays empty. */
export const RenderedUnchanged: Story = { parameters: renderedOnly, render: () => <StatusLane decl={renderedDecl({ status: 'unchanged' })} /> };
/** A commit's diff has no Viewed: the checkbox slot is empty, the `!` still shows. */
export const RenderedReadOnly: Story = {
  parameters: renderedOnly,
  render: () => <StatusLane readOnly decl={renderedDecl({ viewed: true, changed_since_viewed: true })} />,
};
