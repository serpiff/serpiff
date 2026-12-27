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
/** A file without declaration units with a since-viewed diff (Issue #1510): the `from viewed` pill. */
export const ChangedSinceViewedFile: Story = {
  args: { entry: { ...ENTRY, viewed: false, changed_since_viewed: true, since_viewed: true }, fileSinceViewedActive: true },
};
export const Generated: Story = {
  args: {
    entry: { ...ENTRY, path: 'crates/server/src/generated.pb.rs', generated: true, auto_viewed: true, viewed: true },
  },
};
/** The call marks are loading (docs/design.md §72), right after the file name: a ring alone while the answer says no
 * more, shown once it has lasted 0.5s (so it appears half a second after the story opens; still under
 * `prefers-reduced-motion`). */
export const CallMarksLoading: Story = { args: { callMarks: { kind: 'loading' } } };
const PREPARING = { kind: 'loading', progress: { phase: 'preparing' } } as const;
const WAITING = { kind: 'loading', progress: { phase: 'waiting', position: 3 } } as const;
const RUNNING = { kind: 'loading', progress: { phase: 'running', done: 8, total: 23 } } as const;
/** Waiting for the language server. */
export const CallMarksPreparing: Story = { args: { callMarks: PREPARING, callMarksLanguage: 'TypeScript' } };
/** Waiting for the files ahead of it. */
export const CallMarksWaiting: Story = { args: { callMarks: WAITING } };
export const CallMarksRunning: Story = { args: { callMarks: RUNNING } };
export const CallMarksGenerated: Story = { args: { entry: { ...ENTRY, generated: true }, callMarks: RUNNING } };
/** A long path is cut; the status keeps its width. */
export const CallMarksLongPath: Story = {
  args: {
    entry: { ...ENTRY, path: 'web/src/components/DiffView/a/very/deeply/nested/directory/that/goes/on/and/on/FileHeaderWithAVeryLongName.tsx' },
    callMarks: WAITING,
  },
};
const narrow: Story['decorators'] = [
  (Story) => (
    <div style={{ width: 420 }}>
      <Story />
    </div>
  ),
];
/** A narrow header keeps the icon and the number: a dotted ring, a clock and the place, the ring and the count. */
export const CallMarksPreparingNarrow: Story = { ...CallMarksPreparing, decorators: narrow };
export const CallMarksWaitingNarrow: Story = { ...CallMarksWaiting, decorators: narrow };
export const CallMarksRunningNarrow: Story = { ...CallMarksRunning, decorators: narrow };
/** A phone's width with everything a header can hold (large counts, threads, the comment button): what is only read
 * is hidden whole where it does not fit (docs/design.md §13), and the status is its icon alone. */
const phone: Story['decorators'] = [
  (Story) => (
    <div style={{ width: 360 }}>
      <Story />
    </div>
  ),
];
const CROWDED = {
  entry: { ...ENTRY, added: 1302, removed: 941, decls: MANY_DECLS },
  threadCount: 12,
  pendingCount: 3,
  onCommentOnFile: fn(),
};
/** Also changed since viewed and indent-only rows. */
const CROWDED_CHANGED = { ...CROWDED, entry: { ...CROWDED.entry, changed_since_viewed: true, whitespace: 12 } };
/** A generated file (viewed by itself) opened by hand. */
const CROWDED_GENERATED = { ...CROWDED, entry: { ...CROWDED.entry, generated: true, auto_viewed: true, viewed: true } };
export const CallMarksPreparingPhone: Story = { args: { ...CROWDED, callMarks: PREPARING, callMarksLanguage: 'TypeScript' }, decorators: phone };
export const CallMarksWaitingPhone: Story = { args: { ...CROWDED, callMarks: WAITING }, decorators: phone };
export const CallMarksRunningPhone: Story = { args: { ...CROWDED, callMarks: RUNNING }, decorators: phone };
export const CallMarksRunningPhoneChanged: Story = { args: { ...CROWDED_CHANGED, callMarks: RUNNING }, decorators: phone };
export const CallMarksRunningPhoneGenerated: Story = { args: { ...CROWDED_GENERATED, callMarks: RUNNING }, decorators: phone };
/** The same crowded rows without a status. */
export const CrowdedPhone: Story = { args: CROWDED, decorators: phone };
export const CrowdedGeneratedPhone: Story = { args: CROWDED_GENERATED, decorators: phone };
export const CrowdedRenamedPhone: Story = {
  args: { ...CROWDED, entry: { ...CROWDED.entry, kind: { type: 'renamed', from: 'web/src/components/FileHeader.tsx', similarity: 92 } } },
  decorators: phone,
};
/** `from viewed` is a control: it stays. */
export const CrowdedSinceViewedPhone: Story = {
  args: { ...CROWDED_CHANGED, entry: { ...CROWDED_CHANGED.entry, since_viewed: true, decls: null }, fileSinceViewedActive: true },
  decorators: phone,
};
export const CrowdedMarkdownPhone: Story = {
  args: { ...CROWDED, entry: { ...CROWDED.entry, path: 'docs/design.md' }, isMarkdown: true },
  decorators: phone,
};
export const CrowdedStoriesPhone: Story = { args: { ...CROWDED, hasStories: true }, decorators: phone };
export const CrowdedAnnotationsPhone: Story = {
  args: { ...CROWDED, parseError: true, annotations: [ANNOTATION_FAILURE, ANNOTATION_WARNING] },
  decorators: phone,
};
export const CrowdedSearchPhone: Story = { args: { ...CROWDED, matchCount: 5 }, decorators: phone };
/** A name shorter than the path's minimum keeps its own length. */
export const ShortNamePhone: Story = { args: { ...CROWDED, entry: { ...CROWDED.entry, path: 'a.ts' } }, decorators: phone };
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
