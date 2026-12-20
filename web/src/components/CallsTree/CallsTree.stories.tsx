import type { Meta, StoryObj } from '@storybook/react-vite';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { DeclEntry, FileDiff, LspCallersResponse, LspCallsResponse, LspStatusResponse, LspUsagesResponse } from '../../api/types';
import { inSidebar } from '../../../.storybook/decorators';
import { FILES, LSP_STATUS, SESSION_INFO, SETUP_OK, declRef, lspStatusWith } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { CallsTree } from './CallsTree';

const SESSION_ID = SESSION_INFO.id;
const PATH = 'web/src/components/Toast/ToastStack.tsx';
const NAME_LINE = 12;

function entry(over: Partial<DeclEntry> = {}): DeclEntry {
  return {
    key: 'func:ToastStack',
    kind: 'func',
    name: 'ToastStack',
    status: 'modified',
    segments: [{ start: 10, end: 40 }],
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    name_span: { line: NAME_LINE, start_char: 16, end_char: 26 },
    ...over,
  };
}

function diff(decl: DeclEntry | null): FileDiff {
  return {
    rows: [],
    added: 6,
    removed: 2,
    binary: false,
    too_large: false,
    head_sha: null,
    decls: decl ? [decl] : [],
    decls_unavailable: null,
  };
}

const ROOT = declRef(PATH, 'ToastStack', NAME_LINE);

const CALLS: LspCallsResponse = {
  from: ROOT,
  to: [
    {
      decl: declRef(PATH, 'ToastRow', 40, { status: 'added' }),
      name: 'ToastRow',
      from_ranges: [{ start_line: 20, start_character: 8, end_line: 20, end_character: 16 }],
    },
    {
      decl: declRef('web/src/lib/toasts.ts', 'dismissToast', 30, { status: 'unchanged', in_diff: false, key: null, viewed: null, changed_since_viewed: null }),
      name: 'dismissToast',
      from_ranges: [{ start_line: 24, start_character: 8, end_line: 24, end_character: 20 }],
    },
  ],
};

const CALLERS: LspCallersResponse = {
  target: ROOT,
  callers: [
    {
      decl: declRef('web/src/App.tsx', 'App', 60, { status: 'unchanged', in_diff: false, key: null, viewed: null, changed_since_viewed: null }),
      name: 'App',
      from_ranges: [{ start_line: 80, start_character: 6, end_line: 80, end_character: 16 }],
    },
  ],
};

const USAGES: LspUsagesResponse = {
  target: ROOT,
  usages: [
    {
      decl: declRef(PATH, 'ToastRow', 40, { status: 'added' }),
      name: 'ToastRow',
      from_ranges: [{ start_line: 44, start_character: 8, end_line: 44, end_character: 18 }],
    },
    {
      decl: declRef('web/src/App.tsx', 'App', 60, { status: 'unchanged', in_diff: false, key: null, viewed: null, changed_since_viewed: null }),
      name: 'App',
      from_ranges: [{ start_line: 80, start_character: 6, end_line: 80, end_character: 16 }],
    },
  ],
};

const callsKey = keys.lspCalls(SESSION_ID, PATH, NAME_LINE, 16);
const callersKey = keys.lspCallers(SESSION_ID, PATH, NAME_LINE, 16);

function base(status: LspStatusResponse = LSP_STATUS, rootDiff: FileDiff = diff(entry())) {
  return [
    [keys.files(SESSION_ID), FILES],
    [keys.setup(), SETUP_OK],
    [keys.lspStatus(SESSION_ID), status],
    [keys.fileDiff(SESSION_ID, PATH), rootDiff],
  ] as const;
}

const meta = {
  title: 'CallsTree/CallsTree',
  component: CallsTree,
  args: { sessionId: SESSION_ID, direction: 'outgoing', active: true },
  argTypes: { sessionId: { control: false }, active: { control: false } },
  parameters: { queryData: [...base(), [callsKey, CALLS]] },
  beforeEach: () => {
    useAppStore.setState({ callsPin: { path: PATH, key: 'func:ToastStack', commit: null }, callersPin: { path: PATH, key: 'func:ToastStack', commit: null } });
  },
  decorators: [inSidebar(320, 340)],
} satisfies Meta<typeof CallsTree>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Outgoing calls of the pinned root: in-diff declarations show their change status, others are plain. */
export const Calls: Story = {};
export const Callers: Story = {
  args: { direction: 'incoming' },
  parameters: { queryData: [...base(), [callersKey, CALLERS]] },
};
/** The root is a constant: the Usages panel lists where it is used (`lsp/usages`). */
export const Usages: Story = {
  args: { direction: 'incoming' },
  parameters: {
    queryData: [
      ...base(LSP_STATUS, diff(entry({ key: 'const:TOAST_LIMIT', kind: 'const', name: 'TOAST_LIMIT' }))),
      [keys.lspUsages(SESSION_ID, PATH, NAME_LINE, 16), USAGES],
    ],
  },
  beforeEach: () => {
    useAppStore.setState({ callersPin: { path: PATH, key: 'const:TOAST_LIMIT', commit: null } });
  },
};
/** A constant that is used nowhere in the repository. */
export const NoUsages: Story = {
  args: { direction: 'incoming' },
  parameters: {
    queryData: [
      ...base(LSP_STATUS, diff(entry({ key: 'const:TOAST_LIMIT', kind: 'const', name: 'TOAST_LIMIT' }))),
      [keys.lspUsages(SESSION_ID, PATH, NAME_LINE, 16), { target: ROOT, usages: [] }],
    ],
  },
  beforeEach: () => {
    useAppStore.setState({ callersPin: { path: PATH, key: 'const:TOAST_LIMIT', commit: null } });
  },
};
/** A root whose kind has no usages (a namespace): nothing is asked. */
export const UsagesNotShown: Story = {
  args: { direction: 'incoming' },
  parameters: {
    queryData: [...base(LSP_STATUS, diff(entry({ key: 'namespace:Toasts', kind: 'namespace', name: 'Toasts' })))],
  },
  beforeEach: () => {
    useAppStore.setState({ callersPin: { path: PATH, key: 'namespace:Toasts', commit: null } });
  },
};
/** An Option+click on a field name: the root is that position, named after the clicked text, pinned. */
export const PositionRoot: Story = {
  args: { direction: 'incoming' },
  parameters: {
    queryData: [
      ...base(LSP_STATUS, diff(entry())),
      [
        keys.lspUsages(SESSION_ID, PATH, 20, 8),
        { target: declRef(PATH, 'Toast', 12, { kind: 'type' }), usages: USAGES.usages },
      ],
    ],
  },
  beforeEach: () => {
    useAppStore.setState({ callersPin: { kind: 'position', path: PATH, line: 20, character: 8, text: 'visible', commit: null } });
  },
};
/** A position used nowhere in the repository. */
export const PositionRootNoUsages: Story = {
  args: { direction: 'incoming' },
  parameters: {
    queryData: [
      ...base(LSP_STATUS, diff(entry())),
      [keys.lspUsages(SESSION_ID, PATH, 20, 8), { target: ROOT, usages: [] }],
    ],
  },
  beforeEach: () => {
    useAppStore.setState({ callersPin: { kind: 'position', path: PATH, line: 20, character: 8, text: 'visible', commit: null } });
  },
};
/** Nothing selected or pinned yet. */
export const NoRoot: Story = {
  beforeEach: () => {
    useAppStore.setState({ callsPin: null, callersPin: null });
  },
};
export const CallsLoading: Story = { parameters: { queryData: [...base()] } };
export const NoCalls: Story = {
  parameters: { queryData: [...base(), [callsKey, { from: ROOT, to: [] }]] },
};
export const NoCallers: Story = {
  args: { direction: 'incoming' },
  parameters: { queryData: [...base(), [callersKey, { target: ROOT, callers: [] }]] },
};
/** `lsp/status` says the language is starting, and the Calls request is answered 503 `starting` until it is up. */
export const LanguageServerStarting: Story = {
  parameters: {
    queryData: [
      ...base(lspStatusWith('starting')),
      [callsKey, new ApiError(503, 'language server is starting', undefined, undefined, 'starting')],
    ],
  },
};
export const LanguageServerFailed: Story = {
  parameters: { queryData: base(lspStatusWith('failed', 'tsc exited with status 1')) },
};
export const FailedToLoad: Story = {
  parameters: { queryData: [...base(), [callsKey, new ApiError(500, 'internal error')]] },
};
export const LanguageServerOff: Story = {
  parameters: {
    queryData: [
      ...base(lspStatusWith('off', 'disabled in config', false)),
    ],
  },
};
/** A type, const or var is not callable: no query is made. */
export const RootNotCallable: Story = {
  parameters: {
    queryData: [
      ...base(LSP_STATUS, diff(entry({ kind: 'type', key: 'type:ToastStack' }))),
    ],
  },
  beforeEach: () => {
    useAppStore.setState({ callsPin: { path: PATH, key: 'type:ToastStack', commit: null } });
  },
};
/** The pinned declaration was removed by a later push. */
export const RootGone: Story = {
  parameters: {
    queryData: base(LSP_STATUS, diff(null)),
  },
};

const COMMIT = 'c0ffee0123456789c0ffee0123456789c0ffee01';

/** Seeds under a commit's keys (Commits view, docs/design.md §28): the same sidebar, the commit's own cache. */
function commitBase(status: LspStatusResponse) {
  return [
    [keys.commitFiles(SESSION_ID, COMMIT), FILES],
    [keys.setup(), SETUP_OK],
    [keys.commitLspStatus(SESSION_ID, COMMIT), status],
    [keys.commitDiff(SESSION_ID, COMMIT, PATH), diff(entry())],
  ] as const;
}

const inCommit: Story['decorators'] = [
  (Story) => (
    <DiffSourceProvider readOnly commit={COMMIT}>
      <Story />
    </DiffSourceProvider>
  ),
];

/** Commits: the calls come from the commit's worktree (`commit=<sha>`). */
export const InCommit: Story = {
  parameters: { queryData: [...commitBase(LSP_STATUS), [keys.commitLspCalls(SESSION_ID, COMMIT, PATH, NAME_LINE, 16), CALLS]] },
  beforeEach: () => {
    useAppStore.setState({ callsPin: { path: PATH, key: 'func:ToastStack', commit: COMMIT }, callersPin: null });
  },
  decorators: inCommit,
};
/** Commits, first request: the commit's worktree is being checked out before its language server starts. */
export const PreparingWorktree: Story = {
  parameters: {
    queryData: [
      ...commitBase({ ...lspStatusWith('off'), preparing: true }),
      [
        keys.commitLspCalls(SESSION_ID, COMMIT, PATH, NAME_LINE, 16),
        new ApiError(503, 'the commit\'s worktree is being prepared', undefined, undefined, 'starting', undefined, undefined, 'worktree'),
      ],
    ],
  },
  beforeEach: () => {
    useAppStore.setState({ callsPin: { path: PATH, key: 'func:ToastStack', commit: COMMIT }, callersPin: null });
  },
  decorators: inCommit,
};
