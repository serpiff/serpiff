import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { BRANCH_INFO, FILES, SETTINGS } from '../../../.storybook/fixtures';
import { ApiError } from '../../api/client';
import { keys, scopedKeys } from '../../api/queries';
import type { SourceResponse, TreeFiles, WorktreeChanges } from '../../api/types';
import { useEffect } from 'react';
import { useAppStore } from '../../store';
import { addNote, removeSessionNotes } from '../../lib/worktreeNotesStore';
import type { WorktreeChangesState } from '../../lib/useWorktreeChanges';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { SearchProvider } from '../Search/SearchContext';
import { DevelopChanges } from './DevelopChanges';

// docs/design.md §69 「画面」: the band over the worktree's diff, in the place of the chat. The band's states are what is
// shown; the diff under it is Review's, which has its own stories (its data is not served here, so its files only
// show that there are some). `NoChanges` and `EverythingPushed` seed no files, the others do.
const SNAP = { base: 'b'.repeat(40), tree: 'c'.repeat(40) };
const SESSION = BRANCH_INFO.id;

const answer = (over: Partial<WorktreeChanges> = {}): WorktreeChanges => ({
  range: 'branch',
  base_sha: SNAP.base,
  tree_sha: SNAP.tree,
  head_sha: 'h'.repeat(40),
  commits_ahead: 3,
  uncommitted_files: 2,
  files: 5,
  pr_number: null,
  pr_has_more: false,
  ...over,
});
const state = (over: Partial<WorktreeChangesState> = {}): WorktreeChangesState => ({ data: answer(), error: null, loading: false, refresh: fn(), ...over });
/** The changed files of the snapshot: no Viewed state in the Develop changes (§69). */
const DEVELOP_FILES = FILES.slice(0, 5).map((f) => ({ ...f, viewed: false, collapsed: false, changed_since_viewed: false, auto_viewed: false }));
const seeds = (files: typeof DEVELOP_FILES) =>
  [
    [keys.session(SESSION), BRANCH_INFO],
    [keys.settings(), SETTINGS],
    [scopedKeys.files(SESSION, SNAP), files],
  ] as const;
const failure = (code: string) => new ApiError(409, 'failed', undefined, undefined, undefined, undefined, code);

const meta = {
  title: 'Develop/DevelopChanges',
  component: DevelopChanges,
  args: {
    sessionId: SESSION,
    range: 'branch',
    hasPrTarget: false,
    onRange: fn(),
    baseName: 'main',
    changes: state(),
    busy: false,
    covered: false,
    chatName: 'New session',
  },
  parameters: {
    layout: 'fullscreen',
    queryData: seeds(DEVELOP_FILES),
  },
  decorators: [
    (Story) => (
      <DiffSourceProvider readOnly commit={null} snapshot={SNAP}>
        <SearchProvider sessionId={SESSION}>
          <div style={{ display: 'flex', flexDirection: 'column', height: 360, color: 'var(--text)', background: 'var(--bg)' }}>
            <Story />
          </div>
        </SearchProvider>
      </DiffSourceProvider>
    ),
  ],
} satisfies Meta<typeof DevelopChanges>;

export default meta;
type Story = StoryObj<typeof meta>;

/** `Branch`, ahead of the base branch; `Unpushed` is disabled with no pull request (its title says why). */
export const Branch: Story = {};
/** The 0 side is written too. */
export const ZeroCommits: Story = {
  args: { changes: state({ data: answer({ commits_ahead: 0, uncommitted_files: 2, files: 2 }) }) },
  parameters: { queryData: seeds(DEVELOP_FILES.slice(0, 2)) },
};
/** `1 commit` and `1 uncommitted file`. */
export const Singular: Story = { args: { changes: state({ data: answer({ commits_ahead: 1, uncommitted_files: 1 }) }) } };
/** The pull request's commits the worktree does not have, in the warn colour under the summary. */
export const Unpushed: Story = {
  args: {
    range: 'unpushed',
    hasPrTarget: true,
    changes: state({ data: answer({ range: 'unpushed', pr_number: 1131, pr_has_more: true, commits_ahead: 1, uncommitted_files: 0 }) }),
  },
};
/** Claude is answering: the diff is not retaken meanwhile. */
export const ClaudeWorking: Story = { args: { busy: true } };
export const Refreshing: Story = { args: { changes: state({ loading: true }) } };
/** Nothing is on screen before the first snapshot. */
export const FirstSnapshot: Story = { args: { changes: state({ data: null, loading: true }) } };
/** The empty `Branch`. */
export const NoChanges: Story = {
  args: { changes: state({ data: answer({ commits_ahead: 0, uncommitted_files: 0, files: 0 }) }) },
  parameters: { queryData: seeds([]) },
};
/** The empty `Unpushed`: everything is pushed. */
export const EverythingPushed: Story = {
  args: {
    range: 'unpushed',
    hasPrTarget: true,
    changes: state({ data: answer({ range: 'unpushed', pr_number: 1131, commits_ahead: 0, uncommitted_files: 0, files: 0 }) }),
  },
  parameters: { queryData: seeds([]) },
};
// docs/design.md §103 「範囲 `Files`」: the middle shows the chosen file's whole text. The tree is the rail's (`DevelopFilesTree`'s stories).
const TREE_PATHS = ['README.md', 'docs/design.md', 'web/src/main.tsx', 'web/src/App.tsx'];
const treeFiles = (over: Partial<TreeFiles> = {}): TreeFiles => ({ paths: TREE_PATHS, submodules: [], truncated: false, ...over });
const filesSeeds = (tree: TreeFiles, extra: readonly (readonly [readonly unknown[], unknown])[] = []) =>
  [...seeds(DEVELOP_FILES), [keys.snapshotTreeFiles(SESSION, SNAP), tree], ...extra] as const;
const readme: SourceResponse = { path: 'README.md', text: '# serpiff\n\nA local code review tool.\n\n- one\n- two\n', decls: null, unavailable: null };
/** Opens `path` in the worktree's `Files` before the story draws. */
const withOpenFile = (path: string | null) => (Story: () => React.JSX.Element) => {
  useAppStore.setState({ developFiles: path === null ? {} : { [SESSION]: { path, scrollTop: 0 } } });
  return <Story />;
};

/** `Files` with no file chosen. */
export const FilesNothingSelected: Story = {
  args: { range: 'files' },
  parameters: { queryData: filesSeeds(treeFiles()) },
  decorators: [withOpenFile(null)],
};
/** `Files` with a file open: its whole text, with line numbers. */
export const FilesOpenFile: Story = {
  args: { range: 'files' },
  parameters: { queryData: filesSeeds(treeFiles(), [[keys.source(SESSION, 'README.md'), readme]]) },
  decorators: [withOpenFile('README.md')],
};
/** A submodule is a leaf of the tree and says so when opened. */
export const FilesSubmodule: Story = {
  args: { range: 'files' },
  parameters: { queryData: filesSeeds(treeFiles({ paths: [...TREE_PATHS, 'vendor/lib'], submodules: ['vendor/lib'] })) },
  decorators: [withOpenFile('vendor/lib')],
};
// docs/design.md §103 「メモ」: the band shows `Notes N ▾` and `Send to Claude` once a note is kept; the note stands under its line on `Files`, and the
// list says `Lines changed` for one whose lines read differently now.
function SeedNotes({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    removeSessionNotes(SESSION);
    addNote(SESSION, { path: 'README.md', side: 'file', line: 3, startLine: null, range: null, body: 'Say what "local" means here.', quote: ['A local code review tool.'] });
    addNote(SESSION, { path: 'README.md', side: 'file', line: 6, startLine: 5, range: null, body: 'Merge these two bullets.', quote: ['- one', '- two'] });
    addNote(SESSION, { path: 'docs/design.md', side: 'right', line: 12, startLine: null, range: 'branch', body: 'This heading was reworded.', quote: ['## Old heading'] });
    return () => removeSessionNotes(SESSION);
  }, []);
  return <>{children}</>;
}
const withNotes = (Story: () => React.JSX.Element) => (
  <SeedNotes>
    <Story />
  </SeedNotes>
);
/** Two notes on the open file stand under their lines, and a third (on a file whose lines are not read here) waits in the list. */
export const FilesWithNotes: Story = {
  args: { range: 'files' },
  parameters: { queryData: filesSeeds(treeFiles(), [[keys.source(SESSION, 'README.md'), readme]]) },
  decorators: [withNotes, withOpenFile('README.md')],
};
/** An unsent note draft whose file is not in this range's diff can't be drawn: the band says so, with `Discard` (and `Show` where a range would draw it, §103 「メモ」). */
function SeedUnshownDraft({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    const store = useAppStore.getState();
    store.openCommentDraft('web/src/gone.ts', 'right', 7, { mode: 'comment', noteSurface: 'diff', noteRange: 'branch' });
    store.setCommentDraftText('Rename this once the API settles.');
    return () => store.closeCommentDraft();
  }, []);
  return <>{children}</>;
}
export const UnshownNoteDraft: Story = {
  decorators: [(Story) => <SeedUnshownDraft><Story /></SeedUnshownDraft>],
};
/** The narrow screen has no `Files` segment (§98). */
export const NoFilesSegment: Story = { args: { canFiles: false } };
export const WorktreeMissing: Story = { args: { changes: state({ data: null, error: failure('worktree_missing') }) } };
export const PrHeadMissing: Story = { args: { range: 'unpushed', hasPrTarget: true, changes: state({ data: null, error: failure('pr_head_missing') }) } };
/** A session with no commits yet (§79): the files are the uncommitted ones against the empty tree, a thin line says so. */
export const NoCommitsYet: Story = {
  args: { headUnborn: true, changes: state({ data: answer({ commits_ahead: 0, uncommitted_files: 5, files: 5 }) }) },
};
/** The worktree's HEAD was switched to an orphan branch from outside: the snapshot is refused (§69). */
export const UnbornHead: Story = { args: { changes: state({ data: null, error: failure('unborn_head') }) } };
export const OtherFailure: Story = { args: { changes: state({ data: null, error: new Error('git failed') }) } };
