import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, within } from 'storybook/test';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { FileEntry } from '../../api/types';
import { inSidebar, withEmptySearch } from '../../../.storybook/decorators';
import { ANNOTATION_SEEDS, FILES, PROBE_FILES, SESSION_INFO } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { FileTree } from './FileTree';

const SESSION_ID = SESSION_INFO.id;

const WITH_DECLS: FileEntry[] = FILES.map((f) =>
  f.path === 'web/src/components/Toast/ToastStack.tsx'
    ? {
        ...f,
        decls: [
          { key: 'func:ToastStack', kind: 'func', name: 'ToastStack', status: 'modified', viewed: true, changed_since_viewed: false, since_viewed: false },
          { key: 'func:ToastRow', kind: 'func', name: 'ToastRow', status: 'added', viewed: false, changed_since_viewed: false, since_viewed: false },
          { key: 'func:oldToast', kind: 'func', name: 'oldToast', status: 'deleted', viewed: false, changed_since_viewed: true, since_viewed: true },
        ],
      }
    : f,
);

const IMAGE_AND_RENAME: FileEntry[] = [
  ...FILES,
  {
    ...FILES[0],
    path: 'docs/logo/logo.png',
    added: 0,
    removed: 0,
    viewed: false,
    image: { base_bytes: 12400, head_bytes: 15800, too_large: false, lfs: false },
  },
  { ...FILES[0], path: 'web/src/components/Sidebar/Panels.tsx', kind: { type: 'renamed', from: 'web/src/components/Sidebar/Panels.old.tsx', similarity: 88 }, viewed: false },
  { ...FILES[0], path: 'web/src/lib/huge.ts', added: 0, removed: 0, viewed: false, too_large: true },
];

const meta = {
  title: 'FileTree/FileTree',
  component: FileTree,
  args: { sessionId: SESSION_ID },
  argTypes: { sessionId: { control: false } },
  decorators: [inSidebar(320, 520), withEmptySearch],
  parameters: { queryData: [[keys.files(SESSION_ID), FILES]] },
} satisfies Meta<typeof FileTree>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Directories fold; rows show the change kind, line counts, the viewed check and "changed since viewed". */
export const Default: Story = {};
/** A file with a declaration outline gets an expander (closed here). */
export const Declarations: Story = {
  parameters: { queryData: [[keys.files(SESSION_ID), WITH_DECLS]] },
};
/** The expander pressed: the file's declarations with their change status. */
export const DeclarationsExpanded: Story = {
  ...Declarations,
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Show declarations' }));
  },
};
/** Files with CI annotations that bind to the diff show the heaviest level and the count (`✕ 3`: a failure and two warnings on probe.go; `●` for main.go's notice). */
export const WithAnnotations: Story = {
  parameters: { queryData: [...ANNOTATION_SEEDS, [keys.files(SESSION_ID), [...PROBE_FILES, ...FILES]]] },
};
export const ImageRenamedAndTooLarge: Story = {
  parameters: { queryData: [[keys.files(SESSION_ID), IMAGE_AND_RENAME]] },
};
/** `h` hides viewed files; when that empties the tree the snake dozes. */
export const NothingLeft: Story = {
  parameters: { queryData: [[keys.files(SESSION_ID), FILES.map((f) => ({ ...f, viewed: true, changed_since_viewed: false }))]] },
  beforeEach: () => {
    useAppStore.setState({ hideViewed: true });
  },
};
export const HideViewed: Story = {
  beforeEach: () => {
    useAppStore.setState({ hideViewed: true });
  },
};
/** Issue #1557 (docs/design.md §13「ファイル名の絞り込み」): the text cuts the tree to the matching files, every directory open, the count at the box's right end. */
export const Filtered: Story = {
  beforeEach: () => {
    useAppStore.setState({ filesFilter: 'toast' });
  },
};
/** A renamed file matches its old path too (shown under the new one). */
export const FilteredByOldPath: Story = {
  parameters: { queryData: [[keys.files(SESSION_ID), IMAGE_AND_RENAME]] },
  beforeEach: () => {
    useAppStore.setState({ filesFilter: 'Panels.old' });
  },
};
/** Nothing matches. */
export const FilteredNoMatch: Story = {
  beforeEach: () => {
    useAppStore.setState({ filesFilter: 'zzz' });
  },
};
/** What matches is all viewed and hidden by `h`: the text says so. */
export const FilteredAllHidden: Story = {
  beforeEach: () => {
    useAppStore.setState({ hideViewed: true, filesFilter: 'package.json' });
  },
};
export const NoChangedFiles: Story = { parameters: { queryData: [[keys.files(SESSION_ID), []]] } };
export const LoadFailed: Story = {
  parameters: { queryData: [[keys.files(SESSION_ID), new ApiError(500, 'internal error')]] },
};
