import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { fn } from 'storybook/test';

import { keys } from '../../api/queries';
import type { CallMarksResponse, DeclRef, DiffRow } from '../../api/types';
import { LSP_STATUS, SESSION_INFO } from '../../../.storybook/fixtures';
import { withEmptySearch } from '../../../.storybook/decorators';
import { useTheme } from '../../lib/theme';
import { expandBodyWindowAt, resetBodyWindowAt } from '../../lib/peekChain';
import type { PeekChain } from '../../lib/peekChain';
import { useAppStore } from '../../store';
import { PeekStack } from './PeekPanel';

// A peek card of a huge declaration (Issue #152, docs/design.md §10 "巨大な宣言の窓"): only a window
// around the header line is drawn, and gap-style bands stand for the lines above and below. The bands
// work here: the story keeps the chain in state and widens it with the same `expandBodyWindowAt`
// `SplitDiff` uses. Highlighting needs the Web Worker, so the text may stay plain (§26).
const SESSION_ID = SESSION_INFO.id;
const PATH = 'src/generated/api.ts';

function sourceText(total: number): string {
  return Array.from({ length: total }, (_, k) => {
    const n = k + 1;
    if (n === 1) return 'export declare namespace Api {';
    if (n === total) return '}';
    return n % 25 === 0 ? `  export interface Section${n / 25} { id: number; label: string }` : `  // line ${n}`;
  }).join('\n');
}

function decl(total: number, headerLine: number): DeclRef {
  return {
    path: PATH,
    key: 'namespace:Api',
    name: 'Api',
    kind: 'namespace',
    start_line: 1,
    end_line: total,
    in_repo: true,
    in_diff: false,
    status: null,
    viewed: null,
    changed_since_viewed: null,
    is_definition_site: false,
    name_span: null,
    resolved_line: headerLine,
    resolved_char: 0,
    narrowed: false,
    head_end_line: null,
  };
}

function Card({ chain: initial }: { chain: PeekChain }) {
  const theme = useTheme();
  const [chain, setChain] = useState(initial);
  return (
    <PeekStack
      sessionId={SESSION_ID}
      chain={chain}
      theme={theme}
      onOpenNested={fn()}
      onCloseAt={fn()}
      onExpandWindow={(depth, side, amount) => setChain((c) => expandBodyWindowAt(c, depth, side, amount))}
      onBodyChanged={(depth) => setChain((c) => resetBodyWindowAt(c, depth))}
      applyCloseAt={fn()}
      onReturnTo={fn()}
      hostPath="src/client.ts"
      originRow={0}
      originDeclKey={null}
      onBeforeViewedToggle={fn()}
    />
  );
}

function seeds(total: number) {
  return [
    [keys.session(SESSION_ID), SESSION_INFO],
    [keys.lspStatus(SESSION_ID), LSP_STATUS],
    [keys.source(SESSION_ID, PATH), { path: PATH, text: sourceText(total), decls: null, unavailable: null }],
  ] as const;
}

const meta = {
  title: 'DiffView/PeekPanel',
  component: Card,
  // `Card` keeps the chain in state (the bands widen it); a key makes a controls edit of `chain` start over.
  render: (args) => <Card key={JSON.stringify(args.chain)} {...args} />,
  decorators: [
    withEmptySearch,
    (Story) => (
      <div style={{ width: 900, color: 'var(--text)', background: 'var(--bg)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof Card>;

export default meta;
type Story = StoryObj<typeof meta>;

/** 800 lines, header line 400 in the middle: bands above (389 lines) and below (211 lines); click to widen, "all" opens a side. */
export const HugeDeclarationMiddle: Story = {
  args: { chain: [{ decl: decl(800, 400), fromLocalIndex: null }] },
  parameters: { queryData: seeds(800) },
};

/** The header line near the end: the window still starts 10 lines above it and runs to the end (shorter than 200 lines), so only the band above shows. */
export const HugeDeclarationNearEnd: Story = {
  args: { chain: [{ decl: decl(800, 790), fromLocalIndex: null }] },
  parameters: { queryData: seeds(800) },
};

/** The header line near the start: only the band below shows. */
export const HugeDeclarationNearStart: Story = {
  args: { chain: [{ decl: decl(800, 5), fromLocalIndex: null }] },
  parameters: { queryData: seeds(800) },
};

/** 150 lines: at most 200, drawn whole, no band. */
export const SmallDeclaration: Story = {
  args: { chain: [{ decl: decl(150, 75), fromLocalIndex: null }] },
  parameters: { queryData: seeds(150) },
};

const WHITESPACE_LINES = [
  'export declare namespace Api {',
  '\t  mixed: number;', // leading tab + spaces
  '  trailing: string;  ', // trailing spaces
  '  tabbed: string;\t', // trailing tab
  '  const a   = 1;', // alignment run
  '  const bcd = 2;',
  '  full\u3000width: number;', // ideographic space
  '  between words stay plain: 1;',
  '}',
];

/** Issue #201 (docs/design.md §2 "空白の記号"): "Show whitespace" on — `·` for spaces (leading, trailing, runs), `→` for tabs, a frame for U+3000; a single space between words has none. */
export const ShowWhitespace: Story = {
  args: { chain: [{ decl: decl(WHITESPACE_LINES.length, 1), fromLocalIndex: null }] },
  parameters: {
    queryData: [
      [keys.session(SESSION_ID), SESSION_INFO],
      [keys.lspStatus(SESSION_ID), LSP_STATUS],
      [keys.source(SESSION_ID, PATH), { path: PATH, text: WHITESPACE_LINES.join('\n'), decls: null, unavailable: null }],
    ],
  },
  beforeEach: () => {
    useAppStore.setState({ showWhitespace: true });
  },
};

const CALL_SITE_LINES = [
  'export function handle(req: Request) {',
  '  // 日本語のコメント: limit を読む',
  '  const n = limit + 1;',
  '  if (n > limit) return render(limit, "上限");',
  '}',
];

/** A peek opened from a Calls / Usages row (docs/design.md §10 / §12): the use sites (`PeekLink.marks`) get a film on the line and a mark on the identifier, and stay until the card closes. Two sites on one line, one after a Japanese comment. */
export const CallSiteMarks: Story = {
  args: {
    chain: [
      {
        decl: { ...decl(CALL_SITE_LINES.length, 3), name: 'handle', key: 'func:handle', is_definition_site: true },
        fromLocalIndex: null,
        callLine: 3,
        marks: [
          { start_line: 3, start_character: 12, end_line: 3, end_character: 17 },
          { start_line: 4, start_character: 10, end_line: 4, end_character: 15 },
          { start_line: 4, start_character: 31, end_line: 4, end_character: 36 },
        ],
      },
    ],
  },
  parameters: {
    queryData: [
      [keys.session(SESSION_ID), SESSION_INFO],
      [keys.lspStatus(SESSION_ID), LSP_STATUS],
      [keys.source(SESSION_ID, PATH), { path: PATH, text: CALL_SITE_LINES.join('\n'), decls: null, unavailable: null }],
    ],
  },
};

const MARKS_PATH = 'src/handler.ts';
const MARKS_ROWS: DiffRow[] = [
  { kind: 'context', left: { number: 1, text: 'export function handle(req: Request) {' }, right: { number: 1, text: 'export function handle(req: Request) {' } },
  { kind: 'modified', left: { number: 2, text: '  const n = parse(req);' }, right: { number: 2, text: '  const n = parseStrict(req);' } },
  { kind: 'added', left: null, right: { number: 3, text: '  audit(n);' } },
  { kind: 'context', left: { number: 4, text: '  return render(n);' }, right: { number: 4, text: '  return render(n);' } },
  { kind: 'context', left: { number: 5, text: '}' }, right: { number: 5, text: '}' } },
];
const markTarget = (name: string) => ({ path: 'src/util.ts', key: `func:${name}`, name });
const MARKS_RESPONSE: CallMarksResponse = {
  state: 'ready',
  head_sha: 'h',
  marks: [
    { line: 2, start: 12, end: 23, target: markTarget('parseStrict'), kind: 'changed', status: 'added', viewed: false, changed_since_viewed: false },
    { line: 3, start: 2, end: 7, target: markTarget('audit'), kind: 'changed', status: 'modified', viewed: true, changed_since_viewed: false },
    // A context line: no dot.
    { line: 4, start: 9, end: 15, target: markTarget('render'), kind: 'changed', status: 'modified', viewed: false, changed_since_viewed: true },
  ],
};

const marksArgs = {
  chain: [
    {
      decl: { ...decl(MARKS_ROWS.length, 1), path: MARKS_PATH, key: 'func:handle', name: 'handle', in_diff: true, status: 'modified' as const },
      fromLocalIndex: null,
    },
  ],
};
const marksQueryData = [
  [keys.session(SESSION_ID), SESSION_INFO],
  [keys.lspStatus(SESSION_ID), LSP_STATUS],
  [
    keys.fileDiff(SESSION_ID, MARKS_PATH),
    { rows: MARKS_ROWS, added: 2, removed: 1, binary: false, too_large: false, head_sha: 'h', decls: null, decls_unavailable: null },
  ],
  [keys.callMarks(SESSION_ID, MARKS_PATH), MARKS_RESPONSE],
] as const;

/** Issue #1334 (docs/design.md §10 「カードの中の呼び出しの印」): an in-diff card draws the diff body's call dots on the head side of its added / modified lines (Split); the context line has none. */
export const CallMarksSplit: Story = {
  args: marksArgs,
  parameters: { queryData: marksQueryData },
  beforeEach: () => {
    useAppStore.setState({ diffLayout: 'split' });
  },
};

/** The same card in Unified: the dots on the `+` lines only. */
export const CallMarksUnified: Story = {
  args: marksArgs,
  parameters: { queryData: marksQueryData },
  beforeEach: () => {
    useAppStore.setState({ diffLayout: 'unified' });
  },
};
