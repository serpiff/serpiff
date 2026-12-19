import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import type { DeclRef } from '../../api/types';
import { translator } from '../../i18n';
import { definitionsTitle, implementationsTitle } from '../../lib/definitionCandidates';
import { DefinitionPicker } from './DefinitionPicker';

const decl = (over: Partial<DeclRef>): DeclRef => ({
  path: 'src/types.ts',
  key: 'interface:Widget',
  name: 'Widget',
  kind: 'interface',
  start_line: 3,
  end_line: 9,
  in_repo: true,
  in_diff: false,
  status: null,
  viewed: null,
  changed_since_viewed: null,
  is_definition_site: true,
  name_span: null,
  resolved_line: 3,
  resolved_char: 10,
  narrowed: false,
  head_end_line: null,
  ...over,
});

const TWO = [
  decl({}),
  decl({ path: 'src/widget.ts', key: 'class:Widget', kind: 'class', start_line: 12, end_line: 40, resolved_line: 12, in_diff: true, status: 'modified', viewed: false, changed_since_viewed: false }),
];

// `DefinitionPicker` is a portal (`position: fixed`) at the click's position; Up / Down / Enter /
// click choose, Esc / a click outside / a scroll close it.
const meta = {
  title: 'Components/DefinitionPicker',
  component: DefinitionPicker,
  args: { title: definitionsTitle(2, translator('en')), candidates: TWO, point: { x: 40, y: 40 }, onSelect: fn(), onClose: fn() },
  decorators: [
    (Story) => (
      <div style={{ height: 240, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof DefinitionPicker>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Two: Story = {};
export const Implementations: Story = {
  args: { title: implementationsTitle(2, translator('en')) },
};
export const WithStatusBadges: Story = {
  args: {
    title: definitionsTitle(3, translator('en')),
    candidates: [
      ...TWO,
      decl({ path: 'src/legacy.ts', key: 'class:Widget', kind: 'class', start_line: 1, end_line: 5, resolved_line: 1, in_diff: true, status: 'deleted', viewed: true, changed_since_viewed: false }),
    ],
  },
};
// The §72 call mark leads each added / modified row in the diff: not viewed, viewed, changed since
// viewed; the rows outside the diff / unchanged / deleted keep the space so the paths line up. The marked rows
// are listed first whatever order they are given in (§10).
export const WithCallMarks: Story = {
  args: {
    title: implementationsTitle(6, translator('en')),
    candidates: [
      decl({ path: 'src/d.ts', key: 'class:D', kind: 'class' }),
      decl({ path: 'src/a.ts', key: 'class:A', kind: 'class', in_diff: true, status: 'added', viewed: false, changed_since_viewed: false }),
      decl({ path: 'src/e.ts', key: 'class:E', kind: 'class', in_diff: true, status: 'unchanged', viewed: false, changed_since_viewed: false }),
      decl({ path: 'src/b.ts', key: 'class:B', kind: 'class', in_diff: true, status: 'modified', viewed: true, changed_since_viewed: false }),
      decl({ path: 'src/f.ts', key: 'class:F', kind: 'class', in_diff: true, status: 'deleted', viewed: false, changed_since_viewed: false }),
      decl({ path: 'src/c.ts', key: 'class:C', kind: 'class', in_diff: true, status: 'modified', viewed: true, changed_since_viewed: true }),
    ],
  },
};
export const LongPaths: Story = {
  args: {
    candidates: [
      decl({ path: 'packages/very/deeply/nested/directory/structure/for/the/component/types/Widget.d.ts' }),
      decl({ path: 'packages/another/deeply/nested/directory/structure/Widget.ts', key: 'namespace:Widget', kind: 'namespace', name: 'Widget' }),
    ],
  },
};
