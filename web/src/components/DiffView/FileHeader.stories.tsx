import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import type { DeclEntry, DeclSummary, FileEntry } from '../../api/types';
import { withEmptySearch } from '../../../.storybook/decorators';
import { ANNOTATION_FAILURE, ANNOTATION_NOTICE, ANNOTATION_WARNING } from '../../../.storybook/fixtures';
import { FileHeader } from './FileHeader';

const ENTRY: FileEntry = {
  path: 'web/src/components/DiffView/FileHeader.tsx',
  kind: { type: 'modified' },
  added: 42,
  removed: 7,
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
  generated: false,
  viewed_pattern: false,
  auto_viewed: false,
  too_large: false,
};

const decl = (key: string, status: DeclSummary['status']): DeclSummary => ({
  key,
  kind: 'func',
  name: key,
  status,
  viewed: false,
  changed_since_viewed: false,
  since_viewed: false,
});
const MANY_DECLS: DeclSummary[] = [decl('a', 'modified'), decl('b', 'added'), decl('c', 'unchanged')];

const STICKY_UNIT: DeclEntry = {
  key: 'func:FileHeader',
  kind: 'func',
  name: 'FileHeader',
  status: 'modified',
  segments: [{ start: 10, end: 80 }],
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
  name_span: null,
};

const meta = {
  title: 'DiffView/FileHeader',
  component: FileHeader,
  // `FileHeader` reads `useSearchContext()`, which throws outside a provider.
  decorators: [
    (Story) => (
      <div style={{ width: 760, margin: 16, border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
    withEmptySearch,
  ],
  args: {
    entry: ENTRY,
    expanded: true,
    flash: false,
    current: false,
    stuck: false,
    atEnd: false,
    onToggleExpand: fn(),
    onSelectFile: fn(),
    onToggleViewed: fn(),
    parseError: false,
    stickyUnit: null,
    stickyUnitSinceViewedActive: false,
    onToggleStickyDeclViewed: fn(),
    foldAllMode: 'collapse',
    onFoldAll: fn(),
    isMarkdown: false,
    renderedMode: false,
    onSetRenderedMode: fn(),
    isSvg: false,
    svgRendered: false,
    onSetSvgRendered: fn(),
    hasStories: false,
    storiesOn: false,
    onToggleStories: fn(),
    onFoldSticky: fn(),
    threadCount: 0,
    pendingCount: 0,
    annotations: [],
    hideComments: false,
    matchCount: 0,
  },
} satisfies Meta<typeof FileHeader>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Modified: Story = {};
export const Collapsed: Story = { args: { expanded: false } };
export const Viewed: Story = { args: { entry: { ...ENTRY, viewed: true } } };
export const Current: Story = { args: { current: true } };
export const Flash: Story = { args: { flash: true } };
export const Stuck: Story = { args: { stuck: true } };
/** The last section's header: the corners that were square while stuck round again. */
export const AtEnd: Story = { args: { stuck: true, atEnd: true } };
export const Added: Story = { args: { entry: { ...ENTRY, kind: { type: 'added' }, added: 120, removed: 0 } } };
export const Deleted: Story = { args: { entry: { ...ENTRY, kind: { type: 'deleted' }, added: 0, removed: 88 } } };
export const Renamed: Story = {
  args: {
    entry: {
      ...ENTRY,
      kind: { type: 'renamed', from: 'web/src/components/FileHeader.tsx', similarity: 92 },
    },
  },
};
export const IndentOnly: Story = { args: { entry: { ...ENTRY, added: 302, removed: 300, whitespace: 298 } } };
export const ChangedSinceViewed: Story = { args: { entry: { ...ENTRY, viewed: true, changed_since_viewed: true } } };
/** A file without declaration units with a since-viewed diff (Issue #1510): the `from viewed` pill after `!`. */
export const ChangedSinceViewedFile: Story = {
  args: { entry: { ...ENTRY, viewed: false, changed_since_viewed: true, since_viewed: true }, fileSinceViewedActive: true },
};
export const Generated: Story = {
  args: {
    entry: { ...ENTRY, path: 'crates/server/src/generated.pb.rs', generated: true, auto_viewed: true, viewed: true },
  },
};
/** The call marks are loading (docs/design.md §72): a part of a ring turning after the counts, shown once it has
 * lasted 0.5s (so it appears half a second after the story opens; still under `prefers-reduced-motion`). */
export const CallMarksLoading: Story = { args: { callMarks: { kind: 'loading' } } };
/** The call marks are unavailable: a faint slashed ring, the reason in its title. `disabled` / `no_language` show none. */
export const CallMarksUnavailable: Story = { args: { callMarks: { kind: 'unavailable', reason: 'worktree_differs' } } };
export const CallMarksUnavailableNoRoom: Story = { args: { callMarks: { kind: 'unavailable', reason: 'no_room' } } };
export const WithSearchMatches: Story = { args: { matchCount: 5 } };
export const Comments: Story = { args: { threadCount: 3 } };
export const CommentsWithPending: Story = { args: { threadCount: 3, pendingCount: 2 } };
/** The "Comment on this file" button (Issue #801) sits after the comment count. */
export const CommentOnFile: Story = { args: { threadCount: 1, onCommentOnFile: fn() } };
export const CommentsHidden: Story = { args: { threadCount: 3, pendingCount: 1, hideComments: true } };
export const Markdown: Story = {
  args: { entry: { ...ENTRY, path: 'docs/design.md', added: 12, removed: 3 }, isMarkdown: true, renderedMode: true },
};
export const MarkdownRaw: Story = {
  args: { entry: { ...ENTRY, path: 'docs/design.md', added: 12, removed: 3 }, isMarkdown: true, renderedMode: false },
};
export const SvgRendered: Story = {
  args: { entry: { ...ENTRY, path: 'web/public/favicon.svg', added: 4, removed: 4 }, isSvg: true, svgRendered: true },
};
export const SvgRaw: Story = {
  args: { entry: { ...ENTRY, path: 'web/public/favicon.svg', added: 4, removed: 4 }, isSvg: true, svgRendered: false },
};
export const Image: Story = {
  args: {
    entry: {
      ...ENTRY,
      path: 'docs/logo/logo.png',
      added: 0,
      removed: 0,
      image: { base_bytes: 12400, head_bytes: 15800, too_large: false, lfs: false },
    },
  },
};
/** The file's CI annotations that bind to the diff: the heaviest level and the total. */
export const WithAnnotations: Story = {
  args: { annotations: [ANNOTATION_FAILURE, ANNOTATION_WARNING, ANNOTATION_WARNING, ANNOTATION_NOTICE], threadCount: 2 },
};
export const WithStories: Story = { args: { hasStories: true, storiesOn: false } };
export const StoriesOn: Story = { args: { hasStories: true, storiesOn: true } };
export const Declarations: Story = {
  args: {
    entry: {
      ...ENTRY,
      decls: [
        { key: 'func:FileHeader', kind: 'func', name: 'FileHeader', status: 'modified', viewed: true, changed_since_viewed: false, since_viewed: false },
        { key: 'func:FileHeaderPath', kind: 'func', name: 'FileHeaderPath', status: 'added', viewed: false, changed_since_viewed: false, since_viewed: false },
      ],
    },
  },
};
export const DeclarationsParseError: Story = { args: { parseError: true } };
/** The sticky strip under the header names the declaration scrolled past. */
export const StickyDeclaration: Story = {
  args: { stuck: true, stickyUnit: STICKY_UNIT },
};
export const StickyDeclarationSinceViewed: Story = {
  args: {
    stuck: true,
    stickyUnit: { ...STICKY_UNIT, viewed: true, changed_since_viewed: true, since_viewed: true },
    stickyUnitSinceViewedActive: true,
  },
};

/** Changed declarations, none folded: the toggle collapses (▾▾). */
export const FoldAllCollapse: Story = {
  args: { entry: { ...ENTRY, decls: MANY_DECLS }, foldAllMode: 'collapse' },
};
/** Something is folded: the toggle expands (▸▸). */
export const FoldAllExpand: Story = {
  args: { entry: { ...ENTRY, decls: MANY_DECLS }, foldAllMode: 'expand' },
};
