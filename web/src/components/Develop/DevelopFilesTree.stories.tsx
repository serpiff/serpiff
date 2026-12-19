import type { Meta, StoryObj } from '@storybook/react-vite';

import { BRANCH_INFO, FILES } from '../../../.storybook/fixtures';
import { keys, scopedKeys } from '../../api/queries';
import type { TreeFiles } from '../../api/types';
import { useAppStore } from '../../store';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { DevelopFilesTree } from './DevelopFilesTree';

// docs/design.md §103 「範囲 `Files`」: the right rail's Files panel while the range is `Files`. The files the `Branch` diff
// changes carry its M / A mark.
const SNAP = { base: 'b'.repeat(40), tree: 'c'.repeat(40) };
const SESSION = BRANCH_INFO.id;

const DIFF_FILES = FILES.slice(0, 3).map((f) => ({ ...f, viewed: false, collapsed: false, changed_since_viewed: false, auto_viewed: false }));
const PATHS = ['.gitignore', 'Cargo.toml', 'README.md', 'docs/design.md', 'docs/github-api.md', ...DIFF_FILES.map((f) => f.path), 'web/package.json', 'web/src/main.tsx'];
const tree = (over: Partial<TreeFiles> = {}): TreeFiles => ({ paths: PATHS, submodules: [], truncated: false, ...over });
const seeds = (t: TreeFiles) =>
  [
    [keys.session(SESSION), BRANCH_INFO],
    [scopedKeys.files(SESSION, SNAP), DIFF_FILES],
    [keys.snapshotTreeFiles(SESSION, SNAP), t],
  ] as const;

const meta = {
  title: 'Develop/DevelopFilesTree',
  component: DevelopFilesTree,
  args: { sessionId: SESSION },
  parameters: { layout: 'fullscreen', queryData: seeds(tree()) },
  decorators: [
    (Story) => {
      useAppStore.setState({ developFiles: {} });
      return (
        <DiffSourceProvider readOnly commit={null} snapshot={SNAP}>
          <div style={{ display: 'flex', flexDirection: 'column', width: 320, height: 360, color: 'var(--text)', background: 'var(--bg)' }}>
            <Story />
          </div>
        </DiffSourceProvider>
      );
    },
  ],
} satisfies Meta<typeof DevelopFilesTree>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The directories start closed (a repository can have 100,000 files). */
export const Default: Story = {};
/** The list stopped at the limit. */
export const Truncated: Story = { parameters: { queryData: seeds(tree({ truncated: true })) } };
export const Empty: Story = { parameters: { queryData: seeds(tree({ paths: [] })) } };
